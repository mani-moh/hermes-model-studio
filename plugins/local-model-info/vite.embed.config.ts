import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

export default defineConfig({
  plugins: [solid()],
  build: {
    target: "es2021",
    minify: false,
    emptyOutDir: false,
    outDir: "gui",
    lib: {
      entry: "src/gui/embedded.tsx",
      formats: ["iife"],
      name: "ModelStudioEmbed",
      fileName: () => "embed.bundle.js",
    },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
