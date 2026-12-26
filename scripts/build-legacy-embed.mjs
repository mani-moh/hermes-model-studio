// Build the optional Hermes-tab embed with the same local Vite toolchain as
// local-model-info. The plugin package no longer ships the removed
// @opencode/plugin/gui/vite helper.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const plugin = fileURLToPath(new URL("../plugins/local-model-info/", import.meta.url));
const hermesTab = fileURLToPath(new URL("../plugins/hermes-tab/", import.meta.url));
const require = createRequire(path.join(plugin, "package.json"));
const { build } = await import(pathToFileURL(require.resolve("vite")).href);
const { default: solid } = await import(pathToFileURL(require.resolve("vite-plugin-solid")).href);
await build({
  configFile: false,
  root: plugin,
  plugins: [solid()],
  build: {
    target: "esnext",
    minify: false,
    outDir: hermesTab,
    emptyOutDir: false,
    lib: {
      entry: path.join(hermesTab, "src/gui.tsx"),
      formats: ["cjs"],
      fileName: () => "gui-experimental.cjs",
    },
    rollupOptions: {
      external: ["@opencode/plugin/gui", "solid-js", "solid-js/web", "electron", "effect", /^node:/],
      output: { exports: "named" },
    },
  },
});
