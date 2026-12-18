#!/usr/bin/env node
/**
 * One-command Oracle deploy & rollback script for Hermes Model Studio surfaces.
 *
 * Supports:
 *   - Remote SSH deploy/rollback using a single SSH connection with 768-byte
 *     stop-and-wait base64 framing + SHA-256 verification.
 *   - Direct on-host Oracle execution (--local) with no SSH required.
 *   - Atomic 4-surface sync, pre-swap & post-swap `hermes plugins validate`,
 *     backups strictly outside ~/.hermes/plugins/ under
 *     ~/.hermes/backups/plugins/<releaseId>/, live state.json/.env preservation,
 *     automatic rollback on validation/swap failure, --dry-run, and --only filtering.
 *
 * Usage:
 *   node scripts/deploy-oracle.mjs [--local] [--host hermes-oracle] [--bind <ip>] [--only <plugin,...>] [--no-build] [--skip-restart] [--dry-run]
 *   node scripts/deploy-oracle.mjs --rollback [release-id] [--local] [--host hermes-oracle] [--only <plugin,...>] [--skip-restart] [--dry-run]
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

export const STUDIO_SURFACES = [
  {
    id: "hermes-model-studio",
    aliases: ["model-studio"],
    sourceRelDir: "plugins/hermes-model-studio",
    deployTargetName: "model-studio",
    desktopTargetName: "model-studio",
    desktopBundleRelPath: "desktop/plugin.js",
    preserveFiles: ["state.json", ".env"],
    validatePlugin: true,
    buildKinds: ["hermes-bundle"],
    requiredBuiltFiles: [
      "plugin.yaml",
      "__init__.py",
      "dist/core.mjs",
      "dist/contract.json",
      "desktop/plugin.js",
    ],
    excludeSegments: new Set(["__pycache__", "node_modules", ".git", ".DS_Store"]),
    excludeFiles: new Set(["state.json", ".env"]),
    excludeSuffixes: [".pyc"],
    excludePrefixes: [".env."],
  },
  {
    id: "local-model-info",
    aliases: [],
    sourceRelDir: "plugins/local-model-info",
    deployTargetName: null,
    desktopTargetName: null,
    desktopBundleRelPath: null,
    preserveFiles: [],
    validatePlugin: false,
    buildKinds: ["hermes-bundle", "local-model-info-legacy"],
    requiredBuiltFiles: ["package.json", "dist/server/plugin.mjs", "dist/shared/rpc.js"],
    excludeSegments: new Set(["node_modules", ".git", ".DS_Store"]),
    excludeFiles: new Set(),
    excludeSuffixes: [],
    excludePrefixes: [],
  },
  {
    id: "studio-telemetry",
    aliases: [],
    sourceRelDir: "plugins/studio-telemetry",
    deployTargetName: "studio-telemetry",
    desktopTargetName: null,
    desktopBundleRelPath: null,
    preserveFiles: ["state.json", ".env"],
    validatePlugin: true,
    buildKinds: [],
    requiredBuiltFiles: ["plugin.yaml", "__init__.py"],
    excludeSegments: new Set(["__pycache__", "node_modules", ".git", ".DS_Store"]),
    excludeFiles: new Set(["state.json", ".env"]),
    excludeSuffixes: [".pyc"],
    excludePrefixes: [".env."],
  },
  {
    id: "studio-command-center",
    aliases: [],
    sourceRelDir: "plugins/studio-command-center",
    deployTargetName: "studio-command-center",
    desktopTargetName: "studio-command-center",
    desktopBundleRelPath: "desktop/plugin.js",
    preserveFiles: ["state.json", ".env"],
    validatePlugin: true,
    buildKinds: ["command-center"],
    requiredBuiltFiles: [
      "plugin.yaml",
      "dashboard/manifest.json",
      "dashboard/dist/index.js",
      "dashboard/dist/style.css",
      "desktop/plugin.js",
    ],
    excludeSegments: new Set([
      "__pycache__",
      "node_modules",
      "src",
      "tests",
      "scripts",
      ".git",
      ".DS_Store",
    ]),
    excludeFiles: new Set(["state.json", ".env", "tsconfig.json", "build.mjs"]),
    excludeSuffixes: [".pyc"],
    excludePrefixes: [".env."],
  },
];

const ORACLE_SYSTEMD_SERVICES = [
  "hermes-gateway.service",
  "cloudflared-hermes.service",
  "hermes-argonaut.service",
  "hermes-clixad.service",
  "hermes-perch.service",
  "hermes-scoutcode.service",
];

const VALID_SURFACE_IDS = STUDIO_SURFACES.map((s) => s.id);

export function formatHelp() {
  return [
    "Usage:",
    "  node scripts/deploy-oracle.mjs [options]",
    "  node scripts/deploy-oracle.mjs --rollback [release-id] [options]",
    "",
    "Options:",
    "  --local                 Execute directly on the Oracle host (no SSH)",
    "  --host <alias>          SSH host alias (default: hermes-oracle)",
    "  --bind <ip>             SSH source bind IP (default: ORACLE_SSH_BIND env)",
    "  --only <plugin,...>     Comma-separated surface filter:",
    `                          ${VALID_SURFACE_IDS.join(", ")} (alias: model-studio)`,
    "  --no-build              Skip build steps and deploy existing artifacts",
    "  --skip-restart          Do not restart hermes-gateway.service",
    "  --skip-validate         Skip hermes plugins validate checks",
    "  --hermes-home <path>    Override target Hermes home (default: $HERMES_HOME or ~/.hermes)",
    "  --dry-run               Print the execution plan without mutating files or running SSH",
    "  --rollback [id]         Roll back to release <id> or latest backup ('prev')",
    "  -h, --help              Show this help message and exit",
    "",
    "Surfaces:",
    "  1. hermes-model-studio   -> ~/.hermes/plugins/model-studio + desktop-plugins/model-studio/plugin.js",
    "  2. local-model-info      -> builds desktop/plugin.js + legacy dist",
    "  3. studio-telemetry      -> ~/.hermes/plugins/studio-telemetry",
    "  4. studio-command-center -> ~/.hermes/plugins/studio-command-center + desktop-plugins/studio-command-center/plugin.js",
    "",
    "Backups:",
    "  Stored strictly outside ~/.hermes/plugins/ under ~/.hermes/backups/plugins/<releaseId>/",
  ].join("\n");
}

export function validateReleaseId(id) {
  if (!id || typeof id !== "string") {
    throw new Error("Invalid release ID: empty");
  }
  if (id === "." || id === ".." || id.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new Error(`Invalid release ID: ${id}`);
  }
  return id;
}

export function resolveSelectedSurfaces(onlyList) {
  if (!onlyList || onlyList.length === 0) {
    return [...STUDIO_SURFACES];
  }
  const requested = new Set();
  for (const raw of onlyList) {
    const token = String(raw).trim();
    if (!token) continue;
    const match = STUDIO_SURFACES.find((s) => s.id === token || s.aliases.includes(token));
    if (!match) {
      throw new Error(
        `Unknown plugin surface '${token}'. Valid surfaces: ${VALID_SURFACE_IDS.join(", ")} (alias: model-studio)`,
      );
    }
    requested.add(match.id);
  }
  if (requested.size === 0) {
    throw new Error("--only requires at least one plugin surface name");
  }
  return STUDIO_SURFACES.filter((s) => requested.has(s.id));
}

export function resolveHermesHome(hermesHomeOverride = "", env = process.env) {
  const raw = hermesHomeOverride || env.HERMES_HOME || "";
  if (!raw) return path.join(os.homedir(), ".hermes");
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

export function getPluginsDir(hermesHome) {
  return path.join(path.resolve(hermesHome), "plugins");
}

export function getDesktopPluginsDir(hermesHome) {
  return path.join(path.resolve(hermesHome), "desktop-plugins");
}

export function getBackupRoot(hermesHome) {
  return path.join(path.resolve(hermesHome), "backups", "plugins");
}

export function getBackupDir(hermesHome, releaseId) {
  validateReleaseId(releaseId);
  return path.join(getBackupRoot(hermesHome), releaseId);
}

export function isPathInsideDir(parentDir, candidatePath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function assertBackupOutsidePlugins(hermesHome, backupPath) {
  const pluginsDir = getPluginsDir(hermesHome);
  if (isPathInsideDir(pluginsDir, backupPath)) {
    throw new Error(`Unsafe backup path ${backupPath}: must stay outside ${pluginsDir}`);
  }
}

export function parseArgs(argv) {
  const opts = {
    host: "hermes-oracle",
    bind: process.env.ORACLE_SSH_BIND || "",
    local: false,
    noBuild: false,
    skipRestart: false,
    skipValidate: false,
    dryRun: false,
    rollback: null,
    only: [],
    hermesHome: "",
    repoRoot: DEFAULT_REPO_ROOT,
    help: false,
  };

  const readValue = (flag, index, inlineValue) => {
    if (inlineValue !== undefined) {
      if (!inlineValue) throw new Error(`Missing value for ${flag}`);
      return { value: inlineValue, nextIndex: index };
    }
    const next = argv[index + 1];
    if (!next || next.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    const eq = raw.indexOf("=");
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : raw.slice(eq + 1);

    if (flag === "--help" || flag === "-h") {
      opts.help = true;
    } else if (flag === "--host") {
      const r = readValue(flag, i, inlineValue);
      opts.host = r.value;
      i = r.nextIndex;
    } else if (flag === "--bind") {
      const r = readValue(flag, i, inlineValue);
      opts.bind = r.value;
      i = r.nextIndex;
    } else if (flag === "--hermes-home") {
      const r = readValue(flag, i, inlineValue);
      opts.hermesHome = r.value;
      i = r.nextIndex;
    } else if (flag === "--repo-root") {
      const r = readValue(flag, i, inlineValue);
      opts.repoRoot = path.resolve(r.value);
      i = r.nextIndex;
    } else if (flag === "--only") {
      const r = readValue(flag, i, inlineValue);
      for (const part of r.value.split(",")) {
        opts.only.push(part);
      }
      i = r.nextIndex;
    } else if (flag === "--local") {
      opts.local = true;
    } else if (flag === "--no-build") {
      opts.noBuild = true;
    } else if (flag === "--skip-restart") {
      opts.skipRestart = true;
    } else if (flag === "--skip-validate") {
      opts.skipValidate = true;
    } else if (flag === "--dry-run") {
      opts.dryRun = true;
    } else if (flag === "--rollback") {
      if (inlineValue !== undefined) {
        if (!inlineValue) throw new Error("Invalid release ID: empty");
        opts.rollback = inlineValue;
      } else {
        const next = argv[i + 1];
        opts.rollback = next !== undefined && !next.startsWith("-") ? argv[++i] : "prev";
      }
    } else {
      throw new Error(`Unknown option: ${raw}`);
    }
  }

  resolveSelectedSurfaces(opts.only);
  if (opts.rollback !== null && opts.rollback !== "prev") {
    validateReleaseId(opts.rollback);
  }
  return opts;
}

export function makeReleaseId(date = new Date()) {
  return date.toISOString().replace(/[-:.]/g, "").slice(0, 15) + "Z";
}

export function buildDeployPlan(opts, releaseId = makeReleaseId()) {
  validateReleaseId(releaseId);
  const surfaces = resolveSelectedSurfaces(opts.only);
  const mode = opts.local ? "local" : "ssh";
  const hermesHomeDisplay = opts.local
    ? resolveHermesHome(opts.hermesHome)
    : opts.hermesHome || "~/.hermes";
  const backupDir = opts.local
    ? getBackupDir(hermesHomeDisplay, releaseId)
    : `${hermesHomeDisplay.replace(/\/+$/, "")}/backups/plugins/${releaseId}`;
  const pluginsDir = opts.local
    ? getPluginsDir(hermesHomeDisplay)
    : `${hermesHomeDisplay.replace(/\/+$/, "")}/plugins`;

  const normalizedHome = hermesHomeDisplay === "~"
    ? "/home/ubuntu"
    : hermesHomeDisplay.startsWith("~/")
      ? path.posix.join("/home/ubuntu", hermesHomeDisplay.slice(2))
      : hermesHomeDisplay;
  assertBackupOutsidePlugins(normalizedHome, opts.local ? backupDir : `${normalizedHome.replace(/\/+$/, "")}/backups/plugins/${releaseId}`);

  const buildSteps = [];
  if (!opts.noBuild && !opts.rollback) {
    const kinds = new Set();
    for (const s of surfaces) {
      for (const k of s.buildKinds) kinds.add(k);
    }
    if (kinds.has("hermes-bundle")) buildSteps.push("hermes-bundle (scripts/build-hermes.mjs)");
    if (kinds.has("local-model-info-legacy")) buildSteps.push("local-model-info-legacy (npm run build:legacy --prefix plugins/local-model-info)");
    if (kinds.has("command-center")) buildSteps.push("command-center (plugins/studio-command-center/build.mjs)");
  }

  const deployedSurfaces = surfaces.filter((s) => s.deployTargetName);
  return {
    mode,
    host: opts.local ? null : opts.host,
    releaseId,
    rollback: opts.rollback,
    hermesHome: hermesHomeDisplay,
    pluginsDir,
    backupDir,
    surfaces: surfaces.map((s) => s.id),
    deployedSurfaces: deployedSurfaces.map((s) => ({
      id: s.id,
      pluginTarget: opts.local
        ? path.join(pluginsDir, s.deployTargetName)
        : `${pluginsDir}/${s.deployTargetName}`,
      desktopTarget: s.desktopTargetName
        ? opts.local
          ? path.join(getDesktopPluginsDir(hermesHomeDisplay), s.desktopTargetName, "plugin.js")
          : `${hermesHomeDisplay.replace(/\/+$/, "")}/desktop-plugins/${s.desktopTargetName}/plugin.js`
        : null,
      preserveFiles: s.preserveFiles,
    })),
    buildSteps,
    validate: !opts.skipValidate,
    restartGateway: !opts.skipRestart,
  };
}

function formatDryRunPlan(plan) {
  const lines = [];
  if (plan.rollback) {
    lines.push(
      `[dry-run] Would roll back ${plan.mode === "local" ? "local Oracle" : `remote ${plan.host}`} surfaces (${plan.surfaces.join(", ")}) to release: ${plan.rollback}`,
    );
    lines.push(`[dry-run] Backup root (outside plugins/): ${path.posix.dirname(plan.backupDir.replaceAll("\\", "/"))}`);
  } else {
    lines.push(
      `[dry-run] Would ${plan.mode === "local" ? "sync locally" : `upload via SSH stop-and-wait and deploy to ${plan.host}`} release ${plan.releaseId}`,
    );
    lines.push(`[dry-run] Surfaces: ${plan.surfaces.join(", ")}`);
    lines.push(`[dry-run] Build steps: ${plan.buildSteps.length ? plan.buildSteps.join(", ") : "none (--no-build or no buildable surfaces)"}`);
    lines.push(`[dry-run] Backup target (outside plugins/): ${plan.backupDir}`);
  }
  for (const d of plan.deployedSurfaces) {
    lines.push(`[dry-run]   ${d.id} -> ${d.pluginTarget}${d.desktopTarget ? ` + ${d.desktopTarget}` : ""} (preserve: ${d.preserveFiles.join(", ")})`);
  }
  lines.push(`[dry-run] Validate: ${plan.validate ? "hermes plugins validate (pre-swap & post-swap)" : "skipped"}`);
  lines.push(`[dry-run] Gateway restart: ${plan.restartGateway ? "systemctl restart hermes-gateway.service" : "skipped"}`);
  return lines.join("\n");
}

function runBuilds(repoRoot, surfaces) {
  const kinds = new Set();
  for (const s of surfaces) {
    for (const k of s.buildKinds) kinds.add(k);
  }
  const localPkgDir = path.join(repoRoot, "plugins", "local-model-info");
  const sccDir = path.join(repoRoot, "plugins", "studio-command-center");

  if (kinds.has("hermes-bundle")) {
    console.log("Building Hermes Model Studio bundle...");
    execFileSync(process.execPath, [path.join(repoRoot, "scripts", "build-hermes.mjs")], {
      cwd: localPkgDir,
      stdio: "inherit",
    });
  }
  if (kinds.has("local-model-info-legacy")) {
    console.log("Building local-model-info legacy dist...");
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npmCmd, ["run", "build:legacy", "--prefix", localPkgDir], {
      cwd: repoRoot,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
  }
  if (kinds.has("command-center")) {
    console.log("Building studio-command-center bundle...");
    execFileSync(process.execPath, [path.join(sccDir, "build.mjs")], {
      cwd: sccDir,
      stdio: "inherit",
    });
  }
}

function assertBuiltArtifacts(repoRoot, surfaces) {
  for (const s of surfaces) {
    const srcDir = path.join(repoRoot, s.sourceRelDir);
    for (const rel of s.requiredBuiltFiles) {
      const full = path.join(srcDir, rel);
      if (!fs.existsSync(full)) {
        throw new Error(`Missing required artifact for ${s.id}: ${full} (run without --no-build first)`);
      }
    }
  }
}

function shouldIncludeFile(surface, srcRoot, srcPath) {
  const rel = path.relative(srcRoot, srcPath);
  if (!rel) return true;
  const parts = rel.split(path.sep);
  for (const seg of parts) {
    if (surface.excludeSegments.has(seg)) return false;
  }
  const base = parts[parts.length - 1];
  if (surface.excludeFiles.has(base)) return false;
  for (const pfx of surface.excludePrefixes) {
    if (base.startsWith(pfx)) return false;
  }
  for (const sfx of surface.excludeSuffixes) {
    if (base.endsWith(sfx)) return false;
  }
  return true;
}

function stageSurfaces(repoRoot, surfaces, stageRoot) {
  const pluginsStage = path.join(stageRoot, "plugins");
  const desktopStage = path.join(stageRoot, "desktop-plugins");
  fs.mkdirSync(pluginsStage, { recursive: true });
  fs.mkdirSync(desktopStage, { recursive: true });

  for (const s of surfaces) {
    if (!s.deployTargetName) continue;
    const srcDir = path.join(repoRoot, s.sourceRelDir);
    const destPluginDir = path.join(pluginsStage, s.deployTargetName);
    fs.cpSync(srcDir, destPluginDir, {
      recursive: true,
      filter: (p) => shouldIncludeFile(s, srcDir, p),
    });
    if (s.desktopTargetName && s.desktopBundleRelPath) {
      const desktopSrc = path.join(srcDir, s.desktopBundleRelPath);
      const desktopDestDir = path.join(desktopStage, s.desktopTargetName);
      fs.mkdirSync(desktopDestDir, { recursive: true });
      fs.copyFileSync(desktopSrc, path.join(desktopDestDir, "plugin.js"));
    }
  }
}

function resolveHermesCli() {
  const candidates = [
    "hermes",
    path.join(os.homedir(), ".local", "bin", "hermes"),
  ];
  for (const cmd of candidates) {
    if (cmd === "hermes") {
      try {
        execFileSync("hermes", ["--version"], { stdio: "ignore" });
        return "hermes";
      } catch {
        // check fallback path
      }
    } else if (fs.existsSync(cmd)) {
      return cmd;
    }
  }
  throw new Error("Could not locate 'hermes' CLI for plugin validation (pass --skip-validate to bypass)");
}

function validatePluginDirLocal(hermesBin, pluginDir, label) {
  console.log(`Validating ${label} (${pluginDir})...`);
  execFileSync(hermesBin, ["plugins", "validate", pluginDir], {
    stdio: "inherit",
  });
}

function preserveLiveFiles(liveDir, targetDir, preserveFiles) {
  for (const file of preserveFiles) {
    const liveFile = path.join(liveDir, file);
    if (fs.existsSync(liveFile)) {
      fs.copyFileSync(liveFile, path.join(targetDir, file));
    }
  }
}

function atomicSwapDir(sourceDir, liveDir, preserveFiles = []) {
  const parentDir = path.dirname(liveDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const nextDir = `${liveDir}.next`;
  const oldDir = `${liveDir}.old`;
  fs.rmSync(nextDir, { recursive: true, force: true });
  fs.rmSync(oldDir, { recursive: true, force: true });
  fs.cpSync(sourceDir, nextDir, { recursive: true });
  preserveLiveFiles(liveDir, nextDir, preserveFiles);
  const hadLive = fs.existsSync(liveDir);
  if (hadLive) {
    fs.renameSync(liveDir, oldDir);
  }
  try {
    fs.renameSync(nextDir, liveDir);
  } catch (err) {
    if (hadLive && !fs.existsSync(liveDir) && fs.existsSync(oldDir)) {
      fs.renameSync(oldDir, liveDir);
    }
    fs.rmSync(nextDir, { recursive: true, force: true });
    throw err;
  }
  fs.rmSync(oldDir, { recursive: true, force: true });
}

function atomicCopyFile(srcFile, destFile) {
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  const tmpFile = `${destFile}.tmp.${process.pid}`;
  fs.copyFileSync(srcFile, tmpFile);
  fs.renameSync(tmpFile, destFile);
}

function pruneBackupsLocal(backupRoot, keepCount = 8) {
  if (!fs.existsSync(backupRoot)) return;
  const entries = fs
    .readdirSync(backupRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();
  if (entries.length <= keepCount) return;
  for (const old of entries.slice(0, entries.length - keepCount)) {
    fs.rmSync(path.join(backupRoot, old), { recursive: true, force: true });
  }
}

function restoreFromBackupLocal(backupDir, hermesHome, surfaces, opts) {
  const pluginsDir = getPluginsDir(hermesHome);
  const desktopDir = getDesktopPluginsDir(hermesHome);
  const restored = [];
  for (const s of surfaces) {
    if (!s.deployTargetName) continue;
    const backupPlugin = path.join(backupDir, "plugins", s.deployTargetName);
    const livePlugin = path.join(pluginsDir, s.deployTargetName);
    if (fs.existsSync(backupPlugin)) {
      atomicSwapDir(backupPlugin, livePlugin, s.preserveFiles);
      restored.push(s.deployTargetName);
    } else if (opts.removeIfAbsentOnRollback && fs.existsSync(livePlugin)) {
      fs.rmSync(livePlugin, { recursive: true, force: true });
      restored.push(`${s.deployTargetName} (removed new install)`);
    }
    if (s.desktopTargetName) {
      const backupDesktop = path.join(backupDir, "desktop-plugins", s.desktopTargetName, "plugin.js");
      const liveDesktop = path.join(desktopDir, s.desktopTargetName, "plugin.js");
      if (fs.existsSync(backupDesktop)) {
        atomicCopyFile(backupDesktop, liveDesktop);
      } else if (opts.removeIfAbsentOnRollback && fs.existsSync(liveDesktop)) {
        fs.rmSync(liveDesktop, { force: true });
      }
    }
  }
  return restored;
}

function restartAndCheckServicesLocal(skipRestart) {
  if (skipRestart) {
    console.log("SKIP_RESTART=1");
    return;
  }
  execFileSync("sudo", ["-n", "systemctl", "restart", "hermes-gateway.service"], {
    stdio: "inherit",
  });
  execFileSync("sleep", ["4"]);
  for (const svc of ORACLE_SYSTEMD_SERVICES) {
    let active = "unknown";
    try {
      active = execFileSync("systemctl", ["is-active", svc], { encoding: "utf8" }).trim();
    } catch (err) {
      active = String(err?.stdout || "inactive").trim() || "inactive";
    }
    console.log(`SVC ${svc}=${active}`);
  }
}

function runLocalSmokeCheck(hermesHome) {
  const pyBin = path.join(hermesHome, "tools", "python-3.14.9+20261021-linux-arm64", "bin", "python3");
  const agentDir = path.join(hermesHome, "hermes-agent");
  const nodeBin = path.join(hermesHome, "tools", "node-26.12.1-linux-arm64", "bin", "node");
  const modelStudioLive = path.join(getPluginsDir(hermesHome), "model-studio");
  if (!fs.existsSync(pyBin) || !fs.existsSync(agentDir) || !fs.existsSync(modelStudioLive)) {
    return;
  }
  const script = `
import os, sys, time
sys.path.insert(0, sys.argv[1])
sys.path.insert(0, sys.argv[2])
import hermes_bootstrap
os.environ["HERMES_MODEL_STUDIO_NODE"] = sys.argv[3]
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
`;
  execFileSync(pyBin, ["-u", "-IB", "-c", script, modelStudioLive, agentDir, nodeBin], {
    stdio: "inherit",
  });
}

async function runLocalRollback(opts, surfaces) {
  const hermesHome = resolveHermesHome(opts.hermesHome);
  const backupRoot = getBackupRoot(hermesHome);
  assertBackupOutsidePlugins(hermesHome, backupRoot);
  if (!fs.existsSync(backupRoot)) {
    throw new Error(`No backup directory found at ${backupRoot}`);
  }
  let targetId = opts.rollback === "prev" ? "" : validateReleaseId(opts.rollback);
  if (!targetId) {
    const candidates = fs
      .readdirSync(backupRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
    targetId = candidates[candidates.length - 1] || "";
  }
  if (!targetId) {
    throw new Error(`No backup releases found in ${backupRoot}`);
  }
  const backupDir = getBackupDir(hermesHome, targetId);
  assertBackupOutsidePlugins(hermesHome, backupDir);
  if (!fs.existsSync(backupDir)) {
    throw new Error(`Release backup not found: ${backupDir}`);
  }

  const deploySurfaces = surfaces.filter((s) => s.deployTargetName);
  if (opts.only.length > 0) {
    for (const s of deploySurfaces) {
      const hasPlugin = fs.existsSync(path.join(backupDir, "plugins", s.deployTargetName));
      const hasDesktop =
        s.desktopTargetName &&
        fs.existsSync(path.join(backupDir, "desktop-plugins", s.desktopTargetName, "plugin.js"));
      if (!hasPlugin && !hasDesktop) {
        throw new Error(`Backup ${targetId} does not contain surface '${s.id}'`);
      }
    }
  }

  const restored = restoreFromBackupLocal(backupDir, hermesHome, deploySurfaces, {
    removeIfAbsentOnRollback: false,
  });
  if (restored.length === 0) {
    throw new Error(`Backup ${targetId} has no matching plugin artifacts to restore`);
  }

  if (!opts.skipValidate) {
    const hermesBin = resolveHermesCli();
    const pluginsDir = getPluginsDir(hermesHome);
    for (const s of deploySurfaces) {
      if (!s.validatePlugin) continue;
      const liveDir = path.join(pluginsDir, s.deployTargetName);
      if (fs.existsSync(liveDir)) {
        validatePluginDirLocal(hermesBin, liveDir, s.id);
      }
    }
  }

  restartAndCheckServicesLocal(opts.skipRestart);
  console.log(`ROLLED_BACK_TO=${targetId}`);
}

async function runLocalDeploy(opts, surfaces, releaseId) {
  const hermesHome = resolveHermesHome(opts.hermesHome);
  const backupRoot = getBackupRoot(hermesHome);
  const backupDir = getBackupDir(hermesHome, releaseId);
  assertBackupOutsidePlugins(hermesHome, backupRoot);
  assertBackupOutsidePlugins(hermesHome, backupDir);

  if (!opts.noBuild) {
    runBuilds(opts.repoRoot, surfaces);
  }
  assertBuiltArtifacts(opts.repoRoot, surfaces);

  const deploySurfaces = surfaces.filter((s) => s.deployTargetName);
  if (deploySurfaces.length === 0) {
    console.log("Build complete (no deployable plugin surfaces selected).");
    return;
  }

  const stageRoot = path.join(backupRoot, `.staging-${releaseId}`);
  assertBackupOutsidePlugins(hermesHome, stageRoot);
  const pluginsDir = getPluginsDir(hermesHome);
  const desktopDir = getDesktopPluginsDir(hermesHome);
  const hermesBin = opts.skipValidate ? null : resolveHermesCli();

  let backupCreated = false;
  try {
    stageSurfaces(opts.repoRoot, deploySurfaces, stageRoot);
    if (!opts.skipValidate) {
      for (const s of deploySurfaces) {
        if (!s.validatePlugin) continue;
        validatePluginDirLocal(hermesBin, path.join(stageRoot, "plugins", s.deployTargetName), `${s.id} (staged)`);
      }
    }

    fs.mkdirSync(path.join(backupDir, "plugins"), { recursive: true });
    fs.mkdirSync(path.join(backupDir, "desktop-plugins"), { recursive: true });
    backupCreated = true;
    for (const s of deploySurfaces) {
      const livePlugin = path.join(pluginsDir, s.deployTargetName);
      if (fs.existsSync(livePlugin)) {
        fs.cpSync(livePlugin, path.join(backupDir, "plugins", s.deployTargetName), { recursive: true });
      }
      if (s.desktopTargetName) {
        const liveDesktop = path.join(desktopDir, s.desktopTargetName, "plugin.js");
        if (fs.existsSync(liveDesktop)) {
          const bDeskDir = path.join(backupDir, "desktop-plugins", s.desktopTargetName);
          fs.mkdirSync(bDeskDir, { recursive: true });
          fs.copyFileSync(liveDesktop, path.join(bDeskDir, "plugin.js"));
        }
      }
    }

    try {
      for (const s of deploySurfaces) {
        const stagedPlugin = path.join(stageRoot, "plugins", s.deployTargetName);
        const livePlugin = path.join(pluginsDir, s.deployTargetName);
        atomicSwapDir(stagedPlugin, livePlugin, s.preserveFiles);
        if (s.desktopTargetName) {
          const stagedDesktop = path.join(stageRoot, "desktop-plugins", s.desktopTargetName, "plugin.js");
          const liveDesktop = path.join(desktopDir, s.desktopTargetName, "plugin.js");
          atomicCopyFile(stagedDesktop, liveDesktop);
        }
      }

      if (!opts.skipValidate) {
        for (const s of deploySurfaces) {
          if (!s.validatePlugin) continue;
          validatePluginDirLocal(hermesBin, path.join(pluginsDir, s.deployTargetName), `${s.id} (live)`);
        }
      }
    } catch (err) {
      if (backupCreated) {
        console.error(`Deploy failed (${err?.message || err}); rolling back from ${backupDir}...`);
        restoreFromBackupLocal(backupDir, hermesHome, deploySurfaces, {
          removeIfAbsentOnRollback: true,
        });
      }
      throw err;
    }

    pruneBackupsLocal(backupRoot);
    if (deploySurfaces.some((s) => s.deployTargetName === "model-studio")) {
      runLocalSmokeCheck(hermesHome);
    }
    restartAndCheckServicesLocal(opts.skipRestart);
    console.log(`DEPLOYED_RELEASE=${releaseId}`);
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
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
  return execFileSync("ssh", sshArgs(opts, `echo ${b64} | base64 -d | bash`), {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function buildRemoteHermesResolveSnippet() {
  return `
HERMES_BIN="$(command -v hermes 2>/dev/null || true)"
if [ -z "$HERMES_BIN" ] && [ -x "$HOME/.local/bin/hermes" ]; then
  HERMES_BIN="$HOME/.local/bin/hermes"
fi
`;
}

function formatRemoteHermesDirExpr(hermesHome) {
  if (!hermesHome) return '"$HOME/.hermes"';
  if (hermesHome === "~") return '"$HOME"';
  if (hermesHome.startsWith("~/")) {
    const sub = hermesHome.slice(2).replace(/([\"$`])/g, "\\$1");
    return `"$HOME/${sub}"`;
  }
  return JSON.stringify(hermesHome);
}

export function buildRemoteRollbackScript(opts, surfaces) {
  const target = opts.rollback === "prev" ? "" : validateReleaseId(opts.rollback);
  const hermesDirExpr = formatRemoteHermesDirExpr(opts.hermesHome);
  const deployTargets = surfaces.filter((s) => s.deployTargetName).map((s) => s.deployTargetName);
  const desktopTargets = surfaces.filter((s) => s.desktopTargetName).map((s) => s.desktopTargetName);
  const onlyExplicit = opts.only.length > 0 ? "1" : "0";
  return `
set -e
HERMES_DIR=${hermesDirExpr}
BACKUP_ROOT="$HERMES_DIR/backups/plugins"
PLUGINS_DIR="$HERMES_DIR/plugins"
DESKTOP_DIR="$HERMES_DIR/desktop-plugins"
SKIP_VALIDATE=${opts.skipValidate ? "1" : "0"}
DEPLOY_TARGETS="${deployTargets.join(" ")}"
DESKTOP_TARGETS="${desktopTargets.join(" ")}"
ONLY_EXPLICIT=${onlyExplicit}
${buildRemoteHermesResolveSnippet()}
if [ ! -d "$BACKUP_ROOT" ]; then echo "No backup directory found at $BACKUP_ROOT" >&2; exit 1; fi
TARGET="${target}"
if [ -z "$TARGET" ]; then
  TARGET=$(ls -1 "$BACKUP_ROOT" 2>/dev/null | grep -v '^\.' | sort | tail -n 1)
fi
if [ -z "$TARGET" ] || [ ! -d "$BACKUP_ROOT/$TARGET" ]; then
  echo "Release backup not found: $TARGET" >&2; exit 1
fi
BACKUP_DIR="$BACKUP_ROOT/$TARGET"
if [ "$ONLY_EXPLICIT" = "1" ]; then
  for name in $DEPLOY_TARGETS; do
    if [ ! -e "$BACKUP_DIR/plugins/$name" ] && [ ! -f "$BACKUP_DIR/desktop-plugins/$name/plugin.js" ]; then
      echo "Backup $TARGET does not contain surface: $name" >&2; exit 1
    fi
  done
fi
restored=0
for name in $DEPLOY_TARGETS; do
  if [ -d "$BACKUP_DIR/plugins/$name" ]; then
    LIVE="$PLUGINS_DIR/$name"
    NEXT="$PLUGINS_DIR/$name.next"
    OLD="$PLUGINS_DIR/$name.old"
    rm -rf "$NEXT" "$OLD"
    cp -a "$BACKUP_DIR/plugins/$name" "$NEXT"
    for keep in state.json .env; do
      if [ -f "$LIVE/$keep" ]; then cp -a "$LIVE/$keep" "$NEXT/$keep"; fi
    done
    if [ -e "$LIVE" ]; then mv "$LIVE" "$OLD"; fi
    mv "$NEXT" "$LIVE"
    rm -rf "$OLD"
    restored=$((restored + 1))
  fi
done
for name in $DESKTOP_TARGETS; do
  if [ -f "$BACKUP_DIR/desktop-plugins/$name/plugin.js" ]; then
    mkdir -p "$DESKTOP_DIR/$name"
    cp -f "$BACKUP_DIR/desktop-plugins/$name/plugin.js" "$DESKTOP_DIR/$name/plugin.js.tmp"
    mv -f "$DESKTOP_DIR/$name/plugin.js.tmp" "$DESKTOP_DIR/$name/plugin.js"
    restored=$((restored + 1))
  fi
done
if [ "$restored" -eq 0 ]; then
  echo "Backup $TARGET has no matching plugin artifacts to restore" >&2; exit 1
fi
if [ "$SKIP_VALIDATE" != "1" ]; then
  if [ -z "$HERMES_BIN" ]; then echo "hermes CLI not found for plugin validation" >&2; exit 1; fi
  for name in $DEPLOY_TARGETS; do
    if [ -d "$PLUGINS_DIR/$name" ]; then
      "$HERMES_BIN" plugins validate "$PLUGINS_DIR/$name"
    fi
  done
fi
${opts.skipRestart ? 'echo "SKIP_RESTART=1"' : 'sudo -n systemctl restart hermes-gateway.service && sleep 4 && systemctl is-active hermes-gateway.service'}
echo "ROLLED_BACK_TO=$TARGET"
`;
}

export function buildRemoteDeployScript(opts, surfaces, releaseId, remoteTar) {
  const hermesDirExpr = formatRemoteHermesDirExpr(opts.hermesHome);
  const deployTargets = surfaces.filter((s) => s.deployTargetName).map((s) => s.deployTargetName);
  const desktopTargets = surfaces.filter((s) => s.desktopTargetName).map((s) => s.desktopTargetName);
  const runSmoke = deployTargets.includes("model-studio") ? "1" : "0";
  return `
set -e
HERMES_DIR=${hermesDirExpr}
BACKUP_ROOT="$HERMES_DIR/backups/plugins"
BACKUP_DIR="$BACKUP_ROOT/${releaseId}"
STAGE_ROOT="$BACKUP_ROOT/.staging-${releaseId}"
PLUGINS_DIR="$HERMES_DIR/plugins"
DESKTOP_DIR="$HERMES_DIR/desktop-plugins"
SKIP_VALIDATE=${opts.skipValidate ? "1" : "0"}
DEPLOY_TARGETS="${deployTargets.join(" ")}"
DESKTOP_TARGETS="${desktopTargets.join(" ")}"
${buildRemoteHermesResolveSnippet()}
mkdir -p "$STAGE_ROOT" "$PLUGINS_DIR" "$DESKTOP_DIR"
cleanup_stage() { rm -rf "$STAGE_ROOT" "${remoteTar}"; }
trap cleanup_stage EXIT
tar -xzf "${remoteTar}" -C "$STAGE_ROOT"
rm -f "${remoteTar}"
if [ "$SKIP_VALIDATE" != "1" ]; then
  if [ -z "$HERMES_BIN" ]; then echo "hermes CLI not found for plugin validation" >&2; exit 1; fi
  for name in $DEPLOY_TARGETS; do
    "$HERMES_BIN" plugins validate "$STAGE_ROOT/plugins/$name"
  done
fi
mkdir -p "$BACKUP_DIR/plugins" "$BACKUP_DIR/desktop-plugins"
for name in $DEPLOY_TARGETS; do
  if [ -e "$PLUGINS_DIR/$name" ]; then
    cp -a "$PLUGINS_DIR/$name" "$BACKUP_DIR/plugins/$name"
  fi
done
for name in $DESKTOP_TARGETS; do
  if [ -f "$DESKTOP_DIR/$name/plugin.js" ]; then
    mkdir -p "$BACKUP_DIR/desktop-plugins/$name"
    cp -a "$DESKTOP_DIR/$name/plugin.js" "$BACKUP_DIR/desktop-plugins/$name/plugin.js"
  fi
done
rollback_on_error() {
  echo "Deploy failed; rolling back from $BACKUP_DIR..." >&2
  for name in $DEPLOY_TARGETS; do
    LIVE="$PLUGINS_DIR/$name"
    if [ -d "$BACKUP_DIR/plugins/$name" ]; then
      NEXT="$PLUGINS_DIR/$name.next"
      OLD="$PLUGINS_DIR/$name.old"
      rm -rf "$NEXT" "$OLD"
      cp -a "$BACKUP_DIR/plugins/$name" "$NEXT"
      for keep in state.json .env; do
        if [ -f "$LIVE/$keep" ]; then cp -a "$LIVE/$keep" "$NEXT/$keep"; fi
      done
      if [ -e "$LIVE" ]; then mv "$LIVE" "$OLD"; fi
      mv "$NEXT" "$LIVE"
      rm -rf "$OLD"
    else
      rm -rf "$LIVE"
    fi
  done
  for name in $DESKTOP_TARGETS; do
    if [ -f "$BACKUP_DIR/desktop-plugins/$name/plugin.js" ]; then
      mkdir -p "$DESKTOP_DIR/$name"
      cp -f "$BACKUP_DIR/desktop-plugins/$name/plugin.js" "$DESKTOP_DIR/$name/plugin.js.tmp"
      mv -f "$DESKTOP_DIR/$name/plugin.js.tmp" "$DESKTOP_DIR/$name/plugin.js"
    else
      rm -f "$DESKTOP_DIR/$name/plugin.js"
    fi
  done
}
trap 'rollback_on_error; cleanup_stage' ERR
for name in $DEPLOY_TARGETS; do
  LIVE="$PLUGINS_DIR/$name"
  NEXT="$PLUGINS_DIR/$name.next"
  OLD="$PLUGINS_DIR/$name.old"
  rm -rf "$NEXT" "$OLD"
  cp -a "$STAGE_ROOT/plugins/$name" "$NEXT"
  for keep in state.json .env; do
    if [ -f "$LIVE/$keep" ]; then cp -a "$LIVE/$keep" "$NEXT/$keep"; fi
  done
  if [ -e "$LIVE" ]; then mv "$LIVE" "$OLD"; fi
  mv "$NEXT" "$LIVE"
  rm -rf "$OLD"
done
for name in $DESKTOP_TARGETS; do
  SRC="$STAGE_ROOT/desktop-plugins/$name/plugin.js"
  if [ -f "$SRC" ]; then
    mkdir -p "$DESKTOP_DIR/$name"
    cp -f "$SRC" "$DESKTOP_DIR/$name/plugin.js.tmp"
    mv -f "$DESKTOP_DIR/$name/plugin.js.tmp" "$DESKTOP_DIR/$name/plugin.js"
  fi
done
if [ "$SKIP_VALIDATE" != "1" ]; then
  for name in $DEPLOY_TARGETS; do
    "$HERMES_BIN" plugins validate "$PLUGINS_DIR/$name"
  done
fi
trap cleanup_stage ERR
ls -1 "$BACKUP_ROOT" 2>/dev/null | grep -v '^\.' | sort | head -n -8 | while read -r old; do [ -n "$old" ] && rm -rf "$BACKUP_ROOT/$old"; done || true
if [ "${runSmoke}" = "1" ] && [ -x "$HERMES_DIR/tools/python-3.14.9+20261021-linux-arm64/bin/python3" ] && [ -d "$HERMES_DIR/hermes-agent" ]; then
"$HERMES_DIR/tools/python-3.14.9+20261021-linux-arm64/bin/python3" -u -IB - "$PLUGINS_DIR/model-studio" "$HERMES_DIR/hermes-agent" "$HERMES_DIR/tools/node-26.12.1-linux-arm64/bin/node" << 'PYEOF'
import os, sys, time
sys.path.insert(0, sys.argv[1])
sys.path.insert(0, sys.argv[2])
import hermes_bootstrap
os.environ["HERMES_MODEL_STUDIO_NODE"] = sys.argv[3]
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
fi
${opts.skipRestart ? 'echo "SKIP_RESTART=1"' : 'sudo -n systemctl restart hermes-gateway.service && sleep 4'}
for svc in ${ORACLE_SYSTEMD_SERVICES.join(" ")}; do
  printf "SVC %s=%s\\n" "$svc" "$(systemctl is-active "$svc" 2>/dev/null || true)"
done
echo "DEPLOYED_RELEASE=${releaseId}"
`;
}

function syncWindowsDesktopBundles(repoRoot, deploySurfaces) {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) return;
  for (const s of deploySurfaces) {
    if (!s.desktopTargetName || !s.desktopBundleRelPath) continue;
    const localPluginDir = path.join(process.env.LOCALAPPDATA, "hermes", "desktop-plugins", s.desktopTargetName);
    const builtBundle = path.join(repoRoot, s.sourceRelDir, s.desktopBundleRelPath);
    if (fs.existsSync(localPluginDir) && fs.existsSync(builtBundle)) {
      const dest = path.join(localPluginDir, "plugin.js");
      fs.copyFileSync(builtBundle, dest);
      console.log(`Synced local Hermes Desktop plugin bundle -> ${dest} (${fs.statSync(dest).size.toLocaleString()} bytes)`);
    }
  }
}

async function runRemoteDeploy(opts, surfaces, releaseId) {
  if (!opts.noBuild) {
    runBuilds(opts.repoRoot, surfaces);
  }
  assertBuiltArtifacts(opts.repoRoot, surfaces);

  const deploySurfaces = surfaces.filter((s) => s.deployTargetName);
  if (deploySurfaces.length === 0) {
    console.log("Build complete (no deployable plugin surfaces selected).");
    return;
  }

  const localStageDir = fs.mkdtempSync(path.join(os.tmpdir(), `hermes-studio-stage-${releaseId}-`));
  const tarPath = path.join(os.tmpdir(), `hermes-studio-${releaseId}.tar.gz`);
  const remoteTar = `/tmp/hermes-studio-${releaseId}.tar.gz`;
  try {
    stageSurfaces(opts.repoRoot, deploySurfaces, localStageDir);
    console.log(`Packing ${deploySurfaces.map((s) => s.id).join(", ")} -> ${tarPath}`);
    execFileSync("tar", ["-czf", tarPath, "-C", localStageDir, "."], {
      stdio: "inherit",
    });
    await uploadStopAndWait(opts, tarPath, remoteTar);
    console.log(runRemote(opts, buildRemoteDeployScript(opts, deploySurfaces, releaseId, remoteTar)));
    syncWindowsDesktopBundles(opts.repoRoot, deploySurfaces);
  } finally {
    fs.rmSync(localStageDir, { recursive: true, force: true });
    fs.rmSync(tarPath, { force: true });
  }
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(formatHelp());
    return 0;
  }

  const surfaces = resolveSelectedSurfaces(opts.only);
  const releaseId = makeReleaseId();
  const plan = buildDeployPlan(opts, releaseId);

  if (opts.dryRun) {
    console.log(formatDryRunPlan(plan));
    return 0;
  }

  if (opts.rollback) {
    if (opts.local) {
      await runLocalRollback(opts, surfaces);
    } else {
      console.log(runRemote(opts, buildRemoteRollbackScript(opts, surfaces)));
    }
    return 0;
  }

  if (opts.local) {
    await runLocalDeploy(opts, surfaces, releaseId);
  } else {
    await runRemoteDeploy(opts, surfaces, releaseId);
  }
  return 0;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
