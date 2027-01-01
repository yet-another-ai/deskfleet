import type { IncomingMessage, ServerResponse } from "node:http"
import type { Plugin } from "vite"

export const HTML_PREVIEW_FILE_NAME = "html-preview.html"

export const HTML_PREVIEW_DOCUMENT = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>HTML Preview</title>
    <style>
      html,
      body,
      #stage {
        margin: 0;
        width: 100%;
        height: 100%;
        border: 0;
        display: block;
      }
    </style>
  </head>
  <body>
    <!--
      This shell runs in an opaque sandboxed origin with its own policy container so
      previewed HTML does not inherit the host renderer's script-src CSP. Each update
      loads as a blob:null/... document inside a nested sandboxed #stage iframe so
      preview scripts stay isolated from this message listener, cannot resolve relative
      URLs against app bundle assets, and release their Blob URL immediately on load.
    -->
    <iframe id="stage" sandbox="allow-scripts allow-forms" title="HTML Preview"></iframe>
    <script>
      const stage = document.getElementById("stage")
      let pendingUrl

      const revokePending = () => {
        if (!pendingUrl) return
        URL.revokeObjectURL(pendingUrl)
        pendingUrl = undefined
      }

      stage.addEventListener("load", revokePending)
      window.addEventListener("pagehide", revokePending)
      window.addEventListener("message", event => {
        if (event.source !== window.parent || typeof event.data?.html !== "string") return
        revokePending()
        pendingUrl = URL.createObjectURL(new Blob([event.data.html], { type: "text/html;charset=utf-8" }))
        stage.src = pendingUrl
      })
    </script>
  </body>
</html>
`

function createHtmlPreviewMiddleware(getBase: () => string) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const pathname = req.url?.split("?", 1)[0]
    const base = getBase()
    const prefix = base.startsWith("/") ? base.replace(/\/+$/u, "") : ""
    if (pathname !== `${prefix}/${HTML_PREVIEW_FILE_NAME}` && pathname !== `/${HTML_PREVIEW_FILE_NAME}`) {
      next()
      return
    }
    res.statusCode = 200
    res.setHeader("Content-Type", "text/html; charset=utf-8")
    res.end(HTML_PREVIEW_DOCUMENT)
  }
}

export function htmlPreviewAsset(): Plugin {
  let base = "/"
  const middleware = createHtmlPreviewMiddleware(() => base)
  return {
    name: "deskfleet-html-preview-asset",
    configResolved(config) {
      base = config.base
    },
    configureServer(server) {
      server.middlewares.use(middleware)
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware)
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: HTML_PREVIEW_FILE_NAME,
        source: HTML_PREVIEW_DOCUMENT,
      })
    },
  }
}
