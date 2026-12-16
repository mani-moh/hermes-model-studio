import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tscCandidates = [
  path.join(pluginRoot, "node_modules/typescript/bin/tsc"),
  path.resolve(pluginRoot, "../local-model-info/node_modules/typescript/bin/tsc"),
  ...(process.env.NODE_PATH
    ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean).map((p) => path.join(p, "typescript/bin/tsc"))
    : []),
];
const worktreesDir = path.resolve(pluginRoot, "../../..");
if (path.basename(worktreesDir) === ".worktrees") {
  const repoRoot = path.dirname(worktreesDir);
  tscCandidates.push(
    path.join(repoRoot, "plugins/studio-command-center/node_modules/typescript/bin/tsc"),
    path.join(repoRoot, "plugins/local-model-info/node_modules/typescript/bin/tsc"),
  );
}

const tscBin = tscCandidates.find((p) => fs.existsSync(p));
if (!tscBin) {
  throw new Error("Could not find TypeScript compiler (tsc). Run npm install first.");
}

const result = spawnSync(process.execPath, [tscBin, "-p", "tsconfig.json", "--noEmit"], {
  cwd: pluginRoot,
  stdio: "inherit",
});
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
