#!/usr/bin/env bash
set -euo pipefail

host=${1:?Usage: connect-opencode-windows.sh <tailscale-host-or-ip> <windows-user>}
user=${2:?Usage: connect-opencode-windows.sh <tailscale-host-or-ip> <windows-user>}

if [[ ! "$host" =~ ^[A-Za-z0-9._:-]+$ || ! "$user" =~ ^[A-Za-z0-9._\\-]+$ ]]; then
  echo "Invalid host or user." >&2
  exit 2
fi

key="$HOME/.ssh/opencode-windows"
test -f "$key" || { echo "Missing $key" >&2; exit 1; }

mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
awk -v alias="opencode-windows" '
  $0 == "Host " alias { skip=1; next }
  skip && /^Host / { skip=0 }
  !skip { print }
' "$HOME/.ssh/config" 2>/dev/null > "$tmp" || true
cat >> "$tmp" <<EOF
Host opencode-windows
    HostName $host
    User $user
    IdentityFile $key
    RequestTTY no
    StrictHostKeyChecking accept-new
EOF
mv "$tmp" "$HOME/.ssh/config"
chmod 600 "$HOME/.ssh/config"

echo "Testing Windows connection..."
ssh opencode-windows 'powershell -NoProfile -Command "Write-Output (\"connected: $env:COMPUTERNAME\"); Get-Location"'
echo "Saved SSH alias: opencode-windows"
