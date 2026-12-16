import { resolve } from "node:path"
import { defineConfig } from "vite"
import { nodeBuiltins } from "./build/node-builtins.ts"

// Separate output directory keeps the indicator preload independent from the
// main renderer preload; sandboxed preloads cannot import shared chunks.
export default defineConfig({
  build: {
    emptyOutDir: true,
    lib: {
      entry: resolve(import.meta.dirname, "src/preload/remote-control-mini.ts"),
      formats: ["cjs"],
      fileName: () => "index.cjs",
    },
    minify: false,
    outDir: resolve(import.meta.dirname, "out/preload-remote-control-mini"),
    rolldownOptions: {
      external: ["electron", ...nodeBuiltins],
    },
    sourcemap: true,
    target: "node22",
  },
})
