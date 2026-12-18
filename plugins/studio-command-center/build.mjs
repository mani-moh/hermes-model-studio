import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const pluginRoot = path.dirname(fileURLToPath(import.meta.url));

function loadEsbuild() {
  const searchRoots = [
    path.join(pluginRoot, "node_modules"),
    path.resolve(pluginRoot, "../local-model-info/node_modules"),
    ...(process.env.NODE_PATH ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean) : []),
  ];
  const worktreesDir = path.resolve(pluginRoot, "../../..");
  if (path.basename(worktreesDir) === ".worktrees") {
    const repoRoot = path.dirname(worktreesDir);
    searchRoots.push(
      path.join(repoRoot, "plugins/studio-command-center/node_modules"),
      path.join(repoRoot, "plugins/local-model-info/node_modules"),
    );
  }
  for (const nodeModules of searchRoots) {
    const pkg = path.join(nodeModules, "esbuild/package.json");
    if (!fs.existsSync(pkg)) continue;
    try {
      return createRequire(pkg)("esbuild");
    } catch {
      // try next candidate
    }
  }
  throw new Error("Could not resolve esbuild. Run npm install in plugins/studio-command-center or plugins/local-model-info.");
}

const esbuild = loadEsbuild();
const rawCssPlugin = {
  name: "raw-css-loader",
  setup(build) {
    build.onResolve({ filter: /\.css\?raw$/ }, (args) => {
      const absPath = path.resolve(args.resolveDir, args.path.replace(/\?raw$/, ""));
      const relPath = path.relative(pluginRoot, absPath).split(path.sep).join("/");
      return {
        path: relPath,
        namespace: "raw-css",
        pluginData: { absPath },
      };
    });
    build.onLoad({ filter: /.*/, namespace: "raw-css" }, (args) => {
      const absPath = args.pluginData?.absPath ?? path.resolve(pluginRoot, args.path);
      return {
        contents: `export default ${JSON.stringify(fs.readFileSync(absPath, "utf8"))};`,
        loader: "js",
        watchFiles: [absPath],
      };
    });
  },
};

const dashboardDist = path.join(pluginRoot, "dashboard/dist");
const desktopDir = path.join(pluginRoot, "desktop");
fs.mkdirSync(dashboardDist, { recursive: true });
fs.mkdirSync(desktopDir, { recursive: true });

// 1. Official Hermes Web Dashboard plugin bundle (IIFE using window.__HERMES_PLUGIN_SDK__)
await esbuild.build({
  absWorkingDir: pluginRoot,
  entryPoints: ["src/dashboard-entry.ts"],
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: false,
  outfile: "dashboard/dist/index.js",
});

// Copy standalone scoped CSS for Hermes Dashboard manifest
fs.copyFileSync(
  path.join(pluginRoot, "src/styles/command-center.css"),
  path.join(dashboardDist, "style.css"),
);

// 2. Official Hermes Desktop Plugin SDK bundle (ESM using @hermes/plugin-sdk + external react)
await esbuild.build({
  absWorkingDir: pluginRoot,
  entryPoints: ["src/desktop-entry.ts"],
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: false,
  external: ["react", "react/jsx-runtime", "@hermes/plugin-sdk"],
  plugins: [rawCssPlugin],
  outfile: "desktop/plugin.js",
});

const dashSize = fs.statSync(path.join(dashboardDist, "index.js")).size;
const cssSize = fs.statSync(path.join(dashboardDist, "style.css")).size;
const deskSize = fs.statSync(path.join(desktopDir, "plugin.js")).size;
console.log(
  `[studio-command-center] built dashboard/dist/index.js (${(dashSize / 1024).toFixed(1)} kB), ` +
    `dashboard/dist/style.css (${(cssSize / 1024).toFixed(1)} kB), ` +
    `desktop/plugin.js (${(deskSize / 1024).toFixed(1)} kB)`,
);
