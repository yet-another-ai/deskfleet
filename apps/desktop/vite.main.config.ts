import { existsSync, readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { defineConfig } from "vite"
import { nodeBuiltins } from "./build/node-builtins.ts"
import { macArm64, macCross, macIntel } from "./build/target.ts"

export default defineConfig({
  define: { __DESKFLEET_ADHD_SKILL__: JSON.stringify(readFileSync(resolve(import.meta.dirname, "../../.agents/skills/i-have-adhd/SKILL.md"), "utf8")) },
  plugins: [{
    name: "deskfleet-native-addon",
    async generateBundle() {
      const arm64CrossAddon = resolve(import.meta.dirname, "../daemon/dist/macos-arm64/deskfleet.node")
      const addonPath = macIntel
        ? resolve(import.meta.dirname, "../daemon/dist/macos-x64/deskfleet.node")
        : macArm64 && (macCross || existsSync(arm64CrossAddon))
          ? arm64CrossAddon
          : resolve(import.meta.dirname, "../../crates/node/deskfleet.node")
      this.emitFile({
        type: "asset",
        fileName: "deskfleet.node",
        source: await readFile(addonPath),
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
