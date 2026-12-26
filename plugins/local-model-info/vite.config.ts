import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

export default defineConfig({
  plugins: [solid()],
  build: {
    target: "esnext",
    minify: false,
    emptyOutDir: false,
    outDir: ".",
    lib: {
      entry: "src/gui/index.tsx",
      formats: ["cjs"],
      fileName: () => "gui-experimental.cjs",
    },
    rollupOptions: {
      external: ["@opencode/plugin/gui", "@opencode/plugin/rpc", "solid-js", "solid-js/web", "solid-js/store"],
      output: { exports: "named" },
    },
  },
});
