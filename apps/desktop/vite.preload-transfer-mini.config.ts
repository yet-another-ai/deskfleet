import { resolve } from "node:path"
import { defineConfig } from "vite"
import { nodeBuiltins } from "./build/node-builtins.ts"

// Separate output directory keeps the transfer mini window preload independent
// from the main renderer preload; sandboxed preloads cannot import shared chunks.
export default defineConfig({
  build: {
    emptyOutDir: true,
    lib: {
      entry: resolve(import.meta.dirname, "src/preload/transfer-mini.ts"),
      formats: ["cjs"],
      fileName: () => "index.cjs",
    },
    minify: false,
    outDir: resolve(import.meta.dirname, "out/preload-mini"),
    rolldownOptions: {
      external: ["electron", ...nodeBuiltins],
    },
    sourcemap: true,
    target: "node22",
  },
})
