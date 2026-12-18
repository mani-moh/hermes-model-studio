import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  STUDIO_SURFACES as SURFACES,
  assertBackupOutsidePlugins,
  buildDeployPlan,
  buildRemoteDeployScript,
  buildRemoteRollbackScript,
  getBackupDir,
  getBackupRoot,
  getPluginsDir,
  parseArgs,
  resolveSelectedSurfaces,
  validateReleaseId,
} from "../scripts/deploy-oracle.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(repoRoot, "scripts", "deploy-oracle.mjs");

function runCli(args, env = {}) {
  return execFileSync("node", [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function runCliFailure(args, env = {}) {
  let failed = false;
  try {
    runCli(args, env);
  } catch (err) {
    failed = true;
    return { status: err.status, stderr: err.stderr || "", stdout: err.stdout || "" };
  }
  assert.equal(failed, true, `Expected CLI to fail for args: ${args.join(" ")}`);
}

function isInsideDir(parentDir, candidatePath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

test("--help prints usage and documents local, dry-run, only, rollback, and external backup path", () => {
  const out = runCli(["--help"]);
  assert.match(out, /--local/);
  assert.match(out, /--dry-run/);
  assert.match(out, /--only/);
  assert.match(out, /--rollback/);
  assert.match(out, /backups\/plugins\/<releaseId>/);
});

test("--dry-run plans atomic 4-surface SSH deploy with backup outside plugins dir", () => {
  const out = runCli(["--dry-run"]);
  assert.match(out, /\[dry-run\] Would upload via SSH stop-and-wait and deploy to hermes-oracle release/);
  assert.match(out, /\[dry-run\] Backup target \(outside plugins\/\): ~\/\.hermes\/backups\/plugins\//);
  for (const s of SURFACES) {
    assert.match(out, new RegExp(s.id));
  }
  assert.match(out, /preserve: state\.json, \.env/);
  assert.match(out, /desktop-plugins\/model-studio\/plugin\.js/);
  assert.match(out, /desktop-plugins\/studio-command-center\/plugin\.js/);
});

test("--local --dry-run plans direct on-host 4-surface deploy with backup outside plugins dir", () => {
  const tmpHome = path.join(os.tmpdir(), "hermes-dry-run-test-home");
  const out = runCli(["--local", "--dry-run", "--hermes-home", tmpHome]);
  assert.match(out, /\[dry-run\] Would sync locally release/);
  assert.doesNotMatch(out, /Would upload via SSH/);
  assert.ok(out.includes(`Backup target (outside plugins/): ${tmpHome}/backups/plugins/`));
  for (const s of SURFACES) {
    assert.match(out, new RegExp(s.id));
  }
});

test("--rollback --dry-run works for both SSH and --local modes", () => {
  const sshOut = runCli(["--rollback", "--dry-run"]);
  assert.match(sshOut, /\[dry-run\] Would roll back remote hermes-oracle surfaces .* to release: prev/);
  assert.match(sshOut, /Backup root \(outside plugins\/\): ~\/\.hermes\/backups\/plugins/);

  const localOut = runCli(["--local", "--rollback", "20261216-010203Z", "--dry-run"]);
  assert.match(localOut, /\[dry-run\] Would roll back local .* to release: 20261216-010203Z/);
  assert.match(localOut, /backups\/plugins/);
  assert.doesNotMatch(localOut, /Build steps:/);
});

test("invalid release IDs are rejected by validator and CLI --rollback", () => {
  for (const bad of ["", "   ", ".", "..", "../evil", "a/b", "a\\b", "foo..bar", "-leading-dash", "bad id"]) {
    assert.throws(() => validateReleaseId(bad), /Release ID|Invalid release ID/);
  }
  assert.equal(validateReleaseId("20261216-112233Z"), "20261216-112233Z");

  const r1 = runCliFailure(["--rollback", "../escape", "--dry-run"]);
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /Invalid release ID/);

  const r2 = runCliFailure(["--rollback="]);
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /Invalid release ID|Missing value for --rollback/);
});

test("--only filters surfaces accurately and rejects unknown surfaces", () => {
  const single = resolveSelectedSurfaces(["model-studio"]);
  assert.deepEqual(single.map((s) => s.id), ["hermes-model-studio"]);

  const pair = resolveSelectedSurfaces(["studio-telemetry", "studio-command-center"]);
  assert.deepEqual(pair.map((s) => s.id), ["studio-telemetry", "studio-command-center"]);

  const cliOut = runCli(["--local", "--dry-run", "--only", "studio-telemetry"]);
  assert.match(cliOut, /studio-telemetry/);
  assert.doesNotMatch(cliOut, /studio-command-center/);

  const bad = runCliFailure(["--dry-run", "--only", "nonexistent-plugin"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Unknown plugin surface/);
});

test("backup target path stays strictly outside ~/.hermes/plugins/", () => {
  const hermesHome = "/home/oracle/.hermes";
  const pluginsDir = getPluginsDir(hermesHome);
  const backupRoot = getBackupRoot(hermesHome);
  const backupDir = getBackupDir(hermesHome, "20261216-120000Z");

  assert.equal(isInsideDir(pluginsDir, backupRoot), false);
  assert.equal(isInsideDir(pluginsDir, backupDir), false);
  assert.equal(backupDir, "/home/oracle/.hermes/backups/plugins/20261216-120000Z");

  assert.throws(() => assertBackupOutsidePlugins(hermesHome, pluginsDir), /Unsafe backup path|must stay outside/);
  assert.throws(() => assertBackupOutsidePlugins(hermesHome, path.join(pluginsDir, "model-studio.bak")), /Unsafe backup path|must stay outside/);

  const localPlan = buildDeployPlan(parseArgs(["--local", "--hermes-home", hermesHome]), "20261216-120000Z");
  assert.equal(isInsideDir(localPlan.pluginsDir, path.dirname(localPlan.backupDir)), false);
  assert.equal(isInsideDir(localPlan.pluginsDir, localPlan.backupDir), false);

  const sshPlan = buildDeployPlan(parseArgs(["--hermes-home", "~/.hermes"]), "20261216-120000Z");
  assert.equal(sshPlan.backupDir, "~/.hermes/backups/plugins/20261216-120000Z");
  assert.equal(sshPlan.backupDir.startsWith("~/.hermes/plugins"), false);
});

test("generated remote deploy and rollback bash scripts pass bash -n syntax check", () => {
  const opts = parseArgs(["--hermes-home", "~/.hermes"]);
  const deployScript = buildRemoteDeployScript(opts, SURFACES, "20261216-120000Z", "/tmp/test.tar.gz");
  const rollbackScript = buildRemoteRollbackScript({ ...opts, rollback: "20261216-120000Z" }, SURFACES);

  execFileSync("bash", ["-n"], { input: deployScript, encoding: "utf8" });
  execFileSync("bash", ["-n"], { input: rollbackScript, encoding: "utf8" });
});

test("--local end-to-end deploy and rollback in isolated temp directories preserves state.json/.env and isolates backups", () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-oracle-e2e-"));
  try {
    const fakeRepo = path.join(sandbox, "repo");
    const fakeHermes = path.join(sandbox, "hermes-home");
    const validateLog = path.join(sandbox, "validate.log");
    const fakeBinDir = path.join(sandbox, "bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeBin = path.join(fakeBinDir, "hermes");
    const fakeEnv = { PATH: `${fakeBinDir}:${process.env.PATH || ""}` };

    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(validateLog)}
`,
      { mode: 0o755 }
    );

    // Seed fake repo with required pre-built artifacts for all 4 surfaces
    const filesToSeed = {
      "plugins/hermes-model-studio/plugin.yaml": "name: model-studio\n",
      "plugins/hermes-model-studio/__init__.py": "VERSION = 'v2'\n",
      "plugins/hermes-model-studio/studio/__init__.py": "# studio v2\n",
      "plugins/hermes-model-studio/dist/core.mjs": "export const v = 2;\n",
      "plugins/hermes-model-studio/dist/contract.json": "{\"v\":2}\n",
      "plugins/hermes-model-studio/desktop/plugin.js": "console.log('ms-v2');\n",
      "plugins/local-model-info/package.json": "{\"name\":\"local-model-info\"}\n",
      "plugins/local-model-info/dist/server/plugin.mjs": "export {};\n",
      "plugins/local-model-info/dist/shared/rpc.js": "export {};\n",
      "plugins/local-model-info/desktop/plugin.js": "console.log('lmi-v2');\n",
      "plugins/local-model-info/dist/index.js": "export {};\n",
      "plugins/studio-telemetry/plugin.yaml": "name: studio-telemetry\n",
      "plugins/studio-telemetry/__init__.py": "VERSION = 'v2'\n",
      "plugins/studio-telemetry/telemetry/__init__.py": "# tel v2\n",
      "plugins/studio-command-center/plugin.yaml": "name: studio-command-center\n",
      "plugins/studio-command-center/__init__.py": "VERSION = 'v2'\n",
      "plugins/studio-command-center/dashboard/manifest.json": "{\"name\":\"studio-command-center\",\"api\":\"plugin_api.py\"}\n",
      "plugins/studio-command-center/dashboard/dist/index.js": "export {};\n",
      "plugins/studio-command-center/dashboard/dist/style.css": "/* v2 */\n",
      "plugins/studio-command-center/desktop/plugin.js": "console.log('scc-v2');\n",
      "plugins/studio-command-center/package.json": "{\"name\":\"studio-command-center\"}\n",
    };
    for (const [rel, content] of Object.entries(filesToSeed)) {
      const full = path.join(fakeRepo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }

    // Seed pre-existing live v1 plugins + state.json + .env
    const liveMs = path.join(fakeHermes, "plugins", "model-studio");
    fs.mkdirSync(liveMs, { recursive: true });
    fs.writeFileSync(path.join(liveMs, "__init__.py"), "VERSION = 'v1'\n", "utf8");
    fs.writeFileSync(path.join(liveMs, "state.json"), "{\"live\":true}\n", "utf8");
    fs.writeFileSync(path.join(liveMs, ".env"), "API_KEY=keepme\n", "utf8");
    fs.mkdirSync(path.join(fakeHermes, "desktop-plugins", "model-studio"), { recursive: true });
    fs.writeFileSync(path.join(fakeHermes, "desktop-plugins", "model-studio", "plugin.js"), "console.log('ms-v1');\n", "utf8");

    const deployOut = runCli(
      ["--local", "--no-build", "--skip-restart", "--repo-root", fakeRepo, "--hermes-home", fakeHermes],
      fakeEnv
    );
    const releaseMatch = deployOut.match(/DEPLOYED_RELEASE=([A-Za-z0-9._-]+)/);
    assert.ok(releaseMatch, `Expected DEPLOYED_RELEASE in output: ${deployOut}`);
    const releaseId = releaseMatch[1];

    // Verify v2 deployed and live state.json/.env preserved
    assert.equal(fs.readFileSync(path.join(liveMs, "__init__.py"), "utf8"), "VERSION = 'v2'\n");
    assert.equal(fs.readFileSync(path.join(liveMs, "state.json"), "utf8"), "{\"live\":true}\n");
    assert.equal(fs.readFileSync(path.join(liveMs, ".env"), "utf8"), "API_KEY=keepme\n");
    assert.equal(fs.readFileSync(path.join(fakeHermes, "desktop-plugins", "model-studio", "plugin.js"), "utf8"), "console.log('ms-v2');\n");
    assert.equal(fs.readFileSync(path.join(fakeHermes, "plugins", "studio-telemetry", "__init__.py"), "utf8"), "VERSION = 'v2'\n");
    assert.equal(fs.readFileSync(path.join(fakeHermes, "plugins", "studio-command-center", "__init__.py"), "utf8"), "VERSION = 'v2'\n");
    assert.equal(fs.readFileSync(path.join(fakeHermes, "desktop-plugins", "studio-command-center", "plugin.js"), "utf8"), "console.log('scc-v2');\n");

    // Verify backup is strictly outside plugins/ and plugins/ has only the 3 deployed plugins
    const pluginEntries = fs.readdirSync(path.join(fakeHermes, "plugins")).sort();
    assert.deepEqual(pluginEntries, ["model-studio", "studio-command-center", "studio-telemetry"]);
    const backupDir = path.join(fakeHermes, "backups", "plugins", releaseId);
    assert.equal(fs.existsSync(path.join(backupDir, "plugins", "model-studio", "__init__.py")), true);

    // Verify hermes plugins validate ran on staging + live
    const validations = fs.readFileSync(validateLog, "utf8");
    assert.match(validations, /plugins validate .*model-studio/);
    assert.match(validations, /plugins validate .*studio-telemetry/);
    assert.match(validations, /plugins validate .*studio-command-center/);

    // Mutate state.json post-deploy to ensure rollback preserves current live state.json/.env
    fs.writeFileSync(path.join(liveMs, "state.json"), "{\"live\":\"updated\"}\n", "utf8");

    const rollbackOut = runCli(
      ["--local", "--rollback", releaseId, "--skip-restart", "--hermes-home", fakeHermes],
      fakeEnv
    );
    assert.match(rollbackOut, new RegExp(`ROLLED_BACK_TO=${releaseId}`));
    assert.equal(fs.readFileSync(path.join(liveMs, "__init__.py"), "utf8"), "VERSION = 'v1'\n");
    assert.equal(fs.readFileSync(path.join(liveMs, "state.json"), "utf8"), "{\"live\":\"updated\"}\n");
    assert.equal(fs.readFileSync(path.join(fakeHermes, "desktop-plugins", "model-studio", "plugin.js"), "utf8"), "console.log('ms-v1');\n");
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
