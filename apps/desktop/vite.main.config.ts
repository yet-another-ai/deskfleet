import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { defineConfig } from "vite"
import { nodeBuiltins } from "./build/node-builtins.ts"
import { macIntel } from "./build/target.ts"

export default defineConfig({
  define: { __DESKFLEET_ADHD_SKILL__: JSON.stringify(readFileSync(resolve(import.meta.dirname, "../../.agents/skills/i-have-adhd/SKILL.md"), "utf8")) },
  plugins: [{
    name: "deskfleet-native-addon",
    async generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "deskfleet.node",
        source: await readFile(resolve(import.meta.dirname, macIntel
          ? "../daemon/dist/macos-x64/deskfleet.node"
          : "../../crates/node/deskfleet.node")),
      })
    },
  }],
  build: {
    emptyOutDir: true,
    lib: {
      entry: resolve(import.meta.dirname, "src/main/index.ts"),
      formats: ["es"],
      fileName: () => "index.js",
    },
    minify: false,
    outDir: resolve(import.meta.dirname, "out/main"),
    rolldownOptions: {
      // Bundled adapters include CommonJS modules that require Node built-ins.
      platform: "node",
      external: ["electron", ...nodeBuiltins],
    },
    sourcemap: process.env.DESKFLEET_SOURCEMAPS === "1" ? "hidden" : true,
    target: "node22",
  },
})
