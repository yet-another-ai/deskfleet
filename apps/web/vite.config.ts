import { resolve } from "node:path"
import VueI18nPlugin from "@intlify/unplugin-vue-i18n/vite"
import vue from "@vitejs/plugin-vue"
import UnoCSS from "unocss/vite"
import { defineConfig } from "vite"
import { htmlPreviewAsset } from "@deskfleet/components/build/html-preview-asset.ts"
import { pdfjsAssets } from "@deskfleet/components/build/pdfjs-assets.ts"
import { clientCodeSplitting, tresTemplateCompilerOptions } from "@deskfleet/components/chunking.ts"

export default defineConfig({
  plugins: [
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
