#requires -RunAsAdministrator

$ErrorActionPreference = "Stop"
$publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKtoNSNijqLzSxyfS+4Cgsv3ZagGLhG2lyxUhuKPGmXY opencode-windows"

function Find-Tailscale {
    $paths = @(
        "$env:ProgramFiles\Tailscale\tailscale.exe",
        "$env:ProgramFiles(x86)\Tailscale\tailscale.exe",
        (Get-Command tailscale.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
    )
    return $paths | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
}

Write-Host "Installing or locating Tailscale..." -ForegroundColor Cyan
$tailscale = Find-Tailscale
if (-not $tailscale) {
    $installDir = "D:\Apps\Tailscale"
    New-Item -ItemType Directory -Path $installDir -Force | Out-Null
    $release = Invoke-RestMethod "https://pkgs.tailscale.com/stable?mode=json&os=windows"
    $architecture = if ([Environment]::Is64BitOperatingSystem -and $env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "amd64" }
    $msiName = $release.MSIs.$architecture
    if (-not $msiName) { throw "No Tailscale installer is available for this Windows architecture." }
    $msiPath = Join-Path $env:TEMP $msiName
    Invoke-WebRequest "https://pkgs.tailscale.com/stable/$msiName" -OutFile $msiPath
    Start-Process msiexec.exe -Wait -ArgumentList @("/i", $msiPath, "INSTALLDIR=$installDir", "/qn", "/norestart")
    $tailscale = Find-Tailscale
}
if (-not $tailscale) { throw "Tailscale was installed but tailscale.exe could not be found." }

Write-Host "Installing or locating Windows OpenSSH Server..." -ForegroundColor Cyan
$capability = Get-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
if ($capability.State -ne "Installed") {
    Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Host
}

Start-Service sshd -ErrorAction SilentlyContinue
Set-Service -Name sshd -StartupType Automatic

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$isAdministrator = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$sshDirectory = Join-Path $env:USERPROFILE ".ssh"
New-Item -ItemType Directory -Path $sshDirectory -Force | Out-Null

if ($isAdministrator) {
    $authorizedKeys = Join-Path $env:ProgramData "ssh\administrators_authorized_keys"
} else {
    $authorizedKeys = Join-Path $sshDirectory "authorized_keys"
}
New-Item -ItemType Directory -Path (Split-Path $authorizedKeys) -Force | Out-Null
$existingKeys = if (Test-Path $authorizedKeys) { @(Get-Content -Path $authorizedKeys -ErrorAction SilentlyContinue) } else { @() }
if ($existingKeys -notcontains $publicKey) {
    Add-Content -Path $authorizedKeys -Value $publicKey -Encoding ascii -NoNewline
}

if ($isAdministrator) {
    icacls.exe $authorizedKeys /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F" | Out-Null
} else {
    icacls.exe $authorizedKeys /inheritance:r /grant "$env:USERNAME:F" /grant "SYSTEM:F" | Out-Null
}

New-ItemProperty -Path "HKLM:\SOFTWARE\OpenSSH" -Name DefaultShell `
    -Value "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
    -PropertyType String -Force | Out-Null

$defaultRule = Get-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -ErrorAction SilentlyContinue
if ($defaultRule) {
    Disable-NetFirewallRule -Name "OpenSSH-Server-In-TCP" | Out-Null
}
Get-NetFirewallRule -Name "OpenCode-Tailscale-SSH" -ErrorAction SilentlyContinue |
    Remove-NetFirewallRule -ErrorAction SilentlyContinue
New-NetFirewallRule -Name "OpenCode-Tailscale-SSH" `
    -DisplayName "OpenCode SSH over Tailscale" `
    -Enabled True -Direction Inbound -Protocol TCP -LocalPort 22 `
    -RemoteAddress "100.64.0.0/10" -Action Allow | Out-Null

Write-Host "Starting Tailscale sign-in..." -ForegroundColor Cyan
& $tailscale up

$status = $null
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    try {
        $status = (& $tailscale status --json 2>$null | ConvertFrom-Json)
        if ($status -and $status.Self -and $status.Self.Online) { break }
    } catch { }
    Start-Sleep -Seconds 2
}

if (-not $status -or -not $status.Self -or -not $status.Self.Online) {
    Write-Host "Tailscale is not signed in yet. Complete the browser sign-in, then rerun this script." -ForegroundColor Yellow
    exit 2
}

$dnsName = [string]$status.Self.DNSName
$ip = @($status.Self.TailscaleIPs) | Where-Object { $_ -match "^100\." } | Select-Object -First 1
Write-Host ""
Write-Host "OpenCode desktop access is ready." -ForegroundColor Green
Write-Host "SSH host: $dnsName"
Write-Host "SSH IP:   $ip"
Write-Host "User:     $env:USERNAME"
Write-Host "Keep Tailscale running; it is configured to reconnect automatically."
