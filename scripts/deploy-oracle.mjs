#!/usr/bin/env node
/**
 * One-command Oracle deploy & rollback script for hermes-model-studio.
 *
 * Uses a single SSH connection with 768-byte stop-and-wait base64 framing +
 * SHA-256 verification so uploads succeed reliably over cellular tethers and
 * SSH rate limiters (ufw limit 22/tcp), then performs an atomic release swap,
 * restarts hermes-gateway.service, and runs a post-deploy latency smoke check.
 *
 * Usage:
 *   node scripts/deploy-oracle.mjs [--host hermes-oracle] [--bind 10.97.124.103] [--no-build] [--skip-restart]
 *   node scripts/deploy-oracle.mjs --rollback [release-id] [--host hermes-oracle] [--bind ...]
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_DIR = path.join(REPO_ROOT, "plugins", "hermes-model-studio");
const LOCAL_PKG_DIR = path.join(REPO_ROOT, "plugins", "local-model-info");

function parseArgs(argv) {
  const opts = {
    host: "hermes-oracle",
    bind: process.env.ORACLE_SSH_BIND || "",
    noBuild: false,
    skipRestart: false,
    dryRun: false,
    rollback: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--host" && argv[i + 1]) opts.host = argv[++i];
    else if (arg === "--bind" && argv[i + 1]) opts.bind = argv[++i];
    else if (arg === "--no-build") opts.noBuild = true;
    else if (arg === "--skip-restart") opts.skipRestart = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--rollback") {
      const next = argv[i + 1];
      opts.rollback = next && !next.startsWith("--") ? argv[++i] : "prev";
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/deploy-oracle.mjs [--host alias] [--bind ip] [--no-build] [--skip-restart] [--dry-run] [--rollback [id]]");
      process.exit(0);
    }
  }
  return opts;
}

function sshArgs(opts, remoteCmd) {
  const args = [];
  if (opts.bind) args.push("-b", opts.bind);
  args.push(
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=10",
    "-o", "ServerAliveCountMax=6",
    opts.host,
    remoteCmd,
  );
  return args;
}

async function uploadStopAndWait(opts, localPath, remotePath, chunkSize = 768) {
  const data = fs.readFileSync(localPath);
  const sha = createHash("sha256").update(data).digest("hex");
  const total = Math.ceil(data.length / chunkSize);
  console.log(`Uploading ${path.basename(localPath)} (${data.length.toLocaleString()} bytes, ${total} frames, 1 SSH conn)...`);

  const receiver = `python3 -u -c '
import base64, hashlib, os, sys
p = sys.argv[1]
h = hashlib.sha256()
with open(p + ".tmp", "wb") as f:
    print("READY", flush=True)
    for line in sys.stdin:
        line = line.strip()
        if line == "EOF":
            break
        raw = base64.b64decode(line)
        f.write(raw)
        h.update(raw)
        print("OK", flush=True)
os.replace(p + ".tmp", p)
print("SHA:" + h.hexdigest(), flush=True)
' ${remotePath}`;

  await new Promise((resolve, reject) => {
    const proc = spawn("ssh", sshArgs(opts, receiver), { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let buf = "";
    let idx = 0;
    let inFlight = 0;
    let eofSent = false;
    let started = false;
    let done = false;
    const WINDOW = 1;

    const pump = () => {
      while (inFlight < WINDOW && idx < total) {
        const slice = data.subarray(idx * chunkSize, (idx + 1) * chunkSize).toString("base64");
        idx++;
        inFlight++;
        if (idx % 50 === 0 || idx === total) {
          process.stdout.write(`  ${idx}/${total} frames\r`);
        }
        proc.stdin.write(slice + "\n");
      }
      if (idx >= total && inFlight === 0 && !eofSent) {
        eofSent = true;
        proc.stdin.write("EOF\n");
        proc.stdin.end();
      }
    };

    proc.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    proc.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!started && line === "READY") {
          started = true;
          pump();
        } else if (started && line === "OK") {
          inFlight = Math.max(0, inFlight - 1);
          pump();
        } else if (line.startsWith("SHA:")) {
          const got = line.slice(4);
          if (got !== sha) {
            proc.kill();
            return reject(new Error(`SHA-256 mismatch: expected ${sha}, got ${got}`));
          }
          done = true;
        }
      }
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      process.stdout.write("\n");
      if (code === 0 && done) {
        console.log(`Verified ${remotePath} sha256=${sha.slice(0, 12)}`);
        resolve();
      } else {
        reject(new Error(`Upload failed (exit ${code}): ${stderr.trim() || "connection closed"}`));
      }
    });
  });
}

function runRemote(opts, script) {
  const b64 = Buffer.from(script.replace(/\r\n/g, "\n"), "utf8").toString("base64");
  const out = execFileSync("ssh", sshArgs(opts, `echo ${b64} | base64 -d | bash`), {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const releaseId = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15) + "Z";

  if (opts.rollback) {
    const target = opts.rollback === "prev" ? "" : opts.rollback;
    if (target && !/^[A-Za-z0-9._-]+$/.test(target)) {
      throw new Error(`Invalid release ID: ${target}`);
    }
    const rollbackScript = `
set -e
REL_ROOT=/home/ubuntu/.hermes/plugins/.model-studio-releases
LIVE=/home/ubuntu/.hermes/plugins/model-studio
if [ ! -d "$REL_ROOT" ]; then echo "No releases directory found at $REL_ROOT" >&2; exit 1; fi
TARGET="${target}"
if [ -z "$TARGET" ]; then
  TARGET=$(ls -1 "$REL_ROOT" | sort | tail -n 2 | head -n 1)
fi
if [ -z "$TARGET" ] || [ ! -d "$REL_ROOT/$TARGET" ]; then
  echo "Release not found: $TARGET" >&2; exit 1
fi
rm -rf "$LIVE.prev"
if [ -e "$LIVE" ]; then mv "$LIVE" "$LIVE.prev"; fi
cp -a "$REL_ROOT/$TARGET" "$LIVE"
rm -rf "$LIVE.prev"
${opts.skipRestart ? 'echo "SKIP_RESTART=1"' : 'sudo -n systemctl restart hermes-gateway.service && sleep 4 && systemctl is-active hermes-gateway.service'}
echo "ROLLED_BACK_TO=$TARGET"
`;
    if (opts.dryRun) {
      console.log("[dry-run] Would roll back Oracle model-studio to:", opts.rollback);
      return;
    }
    console.log(runRemote(opts, rollbackScript));
    return;
  }

  if (!opts.noBuild) {
    console.log("Building Hermes Model Studio bundle...");
    if (!opts.dryRun) {
      execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "build-hermes.mjs")], {
        cwd: LOCAL_PKG_DIR,
        stdio: "inherit",
      });
    }
  }

  const tarPath = path.join(os.tmpdir(), `hermes-model-studio-${releaseId}.tar.gz`);
  console.log(`Packing ${PLUGIN_DIR} -> ${tarPath}`);
  if (!opts.dryRun) {
    execFileSync("tar", ["-czf", tarPath, "--exclude=__pycache__", "--exclude=*.pyc", "-C", PLUGIN_DIR, "."], {
      stdio: "inherit",
    });
  }

  if (opts.dryRun) {
    console.log(`[dry-run] Would upload and deploy release ${releaseId} to ${opts.host}`);
    return;
  }

  const remoteTar = `/tmp/hermes-model-studio-${releaseId}.tar.gz`;
  try {
    await uploadStopAndWait(opts, tarPath, remoteTar);
    const deployScript = `
set -e
REL_ROOT=/home/ubuntu/.hermes/plugins/.model-studio-releases
REL_DIR="$REL_ROOT/${releaseId}"
LIVE=/home/ubuntu/.hermes/plugins/model-studio
mkdir -p "$REL_DIR"
tar -xzf "${remoteTar}" -C "$REL_DIR"
rm -f "${remoteTar}"
# Snapshot previous live install into releases if not already saved
if [ -d "$LIVE" ] && [ ! -L "$LIVE" ] && [ -z "$(ls -A "$REL_ROOT" | grep -v '^${releaseId}$')" ]; then
  cp -a "$LIVE" "$REL_ROOT/pre-${releaseId}"
fi
rm -rf "$LIVE.next" "$LIVE.old"
cp -a "$REL_DIR" "$LIVE.next"
if [ -e "$LIVE" ]; then mv "$LIVE" "$LIVE.old"; fi
mv "$LIVE.next" "$LIVE"
rm -rf "$LIVE.old"
# Keep the 4 newest releases on disk
ls -1 "$REL_ROOT" | sort | head -n -4 | while read -r old; do rm -rf "$REL_ROOT/$old"; done || true

/home/ubuntu/.hermes/tools/python-3.14.9+20261021-linux-arm64/bin/python3 -u -IB - << 'PYEOF'
import os, sys, time
sys.path.insert(0, "/home/ubuntu/.hermes/plugins/model-studio")
sys.path.insert(0, "/home/ubuntu/.hermes/hermes-agent")
import hermes_bootstrap
os.environ["HERMES_MODEL_STUDIO_NODE"] = "/home/ubuntu/.hermes/tools/node-26.12.1-linux-arm64/bin/node"
from studio.service import StudioService
svc = StudioService()
try:
    t0 = time.monotonic(); c1 = svc.call("catalog", {}); dt1 = (time.monotonic()-t0)*1000
    t1 = time.monotonic(); c2 = svc.call("catalog", {}); dt2 = (time.monotonic()-t1)*1000
    t2 = time.monotonic(); svc.call("settingsGet", {}); dt3 = (time.monotonic()-t2)*1000
    mcount = len(c1.get("models") or [])
    print(f"SMOKE catalog_cold={dt1:.1f}ms catalog_warm={dt2:.1f}ms settingsGet={dt3:.1f}ms models={mcount}", flush=True)
finally:
    svc.close()
PYEOF
${opts.skipRestart ? 'echo "SKIP_RESTART=1"' : 'sudo -n systemctl restart hermes-gateway.service && sleep 4'}
for svc in hermes-gateway.service cloudflared-hermes.service hermes-argonaut.service hermes-clixad.service hermes-perch.service hermes-scoutcode.service; do
  printf "SVC %s=%s\\n" "$svc" "$(systemctl is-active "$svc" 2>/dev/null || true)"
done
echo "DEPLOYED_RELEASE=${releaseId}"
`;
    console.log(runRemote(opts, deployScript));
    if (process.platform === "win32" && process.env.LOCALAPPDATA) {
      const localPluginDir = path.join(process.env.LOCALAPPDATA, "hermes", "desktop-plugins", "model-studio");
      const builtBundle = path.join(PLUGIN_DIR, "desktop", "plugin.js");
      if (fs.existsSync(localPluginDir) && fs.existsSync(builtBundle)) {
        const dest = path.join(localPluginDir, "plugin.js");
        fs.copyFileSync(builtBundle, dest);
        console.log(`Synced local Hermes Desktop plugin bundle -> ${dest} (${fs.statSync(dest).size.toLocaleString()} bytes)`);
      }
    }
  } finally {
    fs.rmSync(tarPath, { force: true });
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
