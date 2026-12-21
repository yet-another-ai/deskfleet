import { execFile } from "node:child_process"
import { resolve } from "node:path"
import type { StorybookConfig } from "@storybook/vue3-vite"
import type { Plugin } from "vite"
import VueI18nPlugin from "@intlify/unplugin-vue-i18n/vite"
import vue from "@vitejs/plugin-vue"
import UnoCSS from "unocss/vite"

const repoRoot = resolve(import.meta.dirname, "../../..")
const viewerUiDir = resolve(repoRoot, "crates/desktop-viewer/ui")
const prepareScript = resolve(repoRoot, "scripts/prepare-viewer-storybook.ts")

function watchNshViewerUi(): Plugin {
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

const config: StorybookConfig = {
  stories: ["../src/components/**/*.stories.ts"],
  staticDirs: [{ from: "./generated/nsh-viewer", to: "/nsh-viewer" }],
  addons: ["@storybook/addon-docs"],
  core: { disableTelemetry: true },
  security: {
    // Allow embedding Storybook dev inside DeskFleet Web Preview iframes (capacitor://localhost, desktop, web).
    insecureRemoteIframeEmbed: true,
  },
  framework: {
    name: "@storybook/vue3-vite",
    options: { docgen: "vue-component-meta" },
  },
  viteFinal(config) {
    config.plugins ??= []
    config.plugins.push(
      watchNshViewerUi(),
      UnoCSS({ configFile: resolve(import.meta.dirname, "../uno.config.ts") }),
      vue({ features: { vapor: true } }),
      VueI18nPlugin({ strictMessage: false, runtimeOnly: true }),
    )
    config.resolve ??= {}
    config.resolve.alias = {
      ...config.resolve.alias,
      "@agentclientprotocol/sdk/unstable": resolve(
        import.meta.dirname,
        "../node_modules/@agentclientprotocol/sdk/dist/v1/unstable/acp.js",
      ),
      "@agentclientprotocol/sdk": resolve(
        import.meta.dirname,
        "../node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js",
      ),
    }
    return config
  },
}

export default config
