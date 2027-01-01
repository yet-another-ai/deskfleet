import { execFile } from "node:child_process"
import { resolve } from "node:path"
import VueI18nPlugin from "@intlify/unplugin-vue-i18n/vite"
import { HstVue } from "@histoire/plugin-vue"
import vue from "@vitejs/plugin-vue"
import { defineConfig } from "histoire"
import UnoCSS from "unocss/vite"
import type { Plugin as VitePlugin } from "vite"
import { htmlPreviewAsset } from "./src/build/html-preview-asset.ts"
import { tresTemplateCompilerOptions } from "./src/chunking.ts"

const packageRoot = import.meta.dirname
const repoRoot = resolve(packageRoot, "../..")
const viewerUiDir = resolve(repoRoot, "crates/desktop-viewer/ui")
const prepareScript = resolve(repoRoot, "scripts/prepare-viewer-story.ts")

function watchNshViewerUi(): VitePlugin {
  return {
    name: "deskfleet-nsh-viewer-watch",
    apply: "serve",
    configureServer(server) {
      server.watcher.add(viewerUiDir)
      let busy = false
      let queued = false
      const rebuild = () => {
        if (busy) { queued = true; return }
        busy = true
        execFile(process.execPath, [prepareScript], { cwd: repoRoot }, (err, _out, stderr) => {
          busy = false
          if (err) server.config.logger.error(`[nsh-viewer] rebuild failed:\n${stderr || err.message}`)
          else server.ws.send({ type: "full-reload" })
          if (queued) { queued = false; rebuild() }
        })
      }
      server.watcher.on("all", (event, file) => {
        if ((event === "change" || event === "add" || event === "unlink") && file.startsWith(viewerUiDir)) rebuild()
      })
    },
  }
}

function bootstrapPlatformBeforeStories(): VitePlugin {
  const bootstrapImport = JSON.stringify(resolve(packageRoot, "histoire/bootstrap-platform.ts"))
  return {
    name: "deskfleet-histoire-bootstrap",
    enforce: "post",
    transform(code, id) {
      const cleanId = id.split("?", 1)[0] ?? id
      if (cleanId.endsWith(".story.vue") || cleanId.endsWith("/src/i18n/index.ts")) {
        return `import ${bootstrapImport}\n${code}`
      }
    },
  }
}

export default defineConfig({
  plugins: [
    HstVue(),
    {
      name: "deskfleet-histoire",
      viteConfig() {
        // Histoire dev runs two Vite servers (Node collection + browser client) in the
        // same process, and @vitejs/plugin-vue shares a module-level descriptor/script
        // cache across instances. Keep global Vapor off here (matching VitePress and
        // Vitest) so browser transforms never poison Node CJS collection; per-file
        // `<script setup vapor>` remains supported via @histoire/plugin-vue + vaporInteropPlugin.
        return {
          publicDir: resolve(packageRoot, "histoire/generated"),
          plugins: [
            htmlPreviewAsset(),
            watchNshViewerUi(),
            UnoCSS({ configFile: resolve(packageRoot, "uno.config.ts") }),
            vue({ ...tresTemplateCompilerOptions }),
            VueI18nPlugin({ strictMessage: false, runtimeOnly: true }),
            bootstrapPlatformBeforeStories(),
          ],
          resolve: {
            alias: {
              "@agentclientprotocol/sdk/unstable": resolve(
                packageRoot,
                "node_modules/@agentclientprotocol/sdk/dist/v1/unstable/acp.js",
              ),
              "@agentclientprotocol/sdk": resolve(
                packageRoot,
                "node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js",
              ),
            },
          },
        }
      },
    },
  ],
  storyMatch: ["src/**/*.story.vue"],
  setupFile: {
    browser: "histoire/setup.browser.ts",
    server: "histoire/bootstrap-platform.ts",
  },
  defaultStoryProps: {
    layout: {
      type: "single",
    },
  },
  theme: {
    title: "DeskFleet Components",
    defaultColorScheme: "auto",
    storeColorScheme: true,
    darkClass: "dark",
  },
  tree: {
    file: "title",
    order: "asc",
  },
})
