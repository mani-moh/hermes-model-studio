// Unsupported legacy OpenCode embed; never part of the native Hermes build.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const plugin = fileURLToPath(new URL("../plugins/local-model-info/", import.meta.url));
const require = createRequire(path.join(plugin, "package.json"));
const { build } = await import(pathToFileURL(require.resolve("vite")).href);
const { gui } = await import(pathToFileURL(path.join(plugin, "node_modules/@opencode/plugin/dist/gui/vite.js")).href);
await build({ configFile: false, root: plugin,
  plugins: [gui({ entry: "../hermes-tab/src/gui.tsx", outFile: "../hermes-tab/gui-experimental.cjs" })],
  build: { target: "esnext", minify: false },
});
