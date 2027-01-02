import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { resolve } from "node:path"
import VueI18nPlugin from "@intlify/unplugin-vue-i18n/vite"
import vue from "@vitejs/plugin-vue"
import UnoCSS from "unocss/vite"
import { defineConfig } from "vite"
import { htmlPreviewAsset } from "@deskfleet/components/build/html-preview-asset.ts"
import { pdfjsAssets } from "@deskfleet/components/build/pdfjs-assets.ts"
import { clientCodeSplitting, tresTemplateCompilerOptions } from "@deskfleet/components/chunking.ts"

// A worker built under assets/ cannot control the app at its parent URL.
// Keep the same stable app-root script and scope in development and production.
const mediaScript = () => stripTypeScriptTypes(readFileSync(resolve(import.meta.dirname, "src/deskfleet-media-worker.ts"), "utf8"))

export default defineConfig({
  plugins: [
    {
      name: "deskfleet-media-worker",
      configureServer(server) {
        server.middlewares.use(`${server.config.base}deskfleet-media.js`, (_request, response) => {
          response.setHeader("Content-Type", "text/javascript; charset=utf-8")
          response.end(mediaScript())
        })
      },
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "deskfleet-media.js", source: mediaScript() })
      },
    },
    htmlPreviewAsset(),
    pdfjsAssets(),
    UnoCSS({ configFile: resolve(import.meta.dirname, "../../packages/components/uno.config.ts") }),
    vue({ features: { vapor: true }, ...tresTemplateCompilerOptions }),
    VueI18nPlugin({ strictMessage: false, runtimeOnly: true }),
  ],
  server: { host: "localhost", port: 5174, strictPort: true },
  build: {
    sourcemap: process.env.DESKFLEET_SOURCEMAPS === "1" ? "hidden" : false,
    target: "es2023",
    rolldownOptions: { output: { codeSplitting: clientCodeSplitting, strictExecutionOrder: true } },
  },
})
