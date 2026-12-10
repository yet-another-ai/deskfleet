import { invoke } from "injeca"
import { defineUiPlugin, previewSdkKey } from "../../sdk/index.ts"

export const pdfUiPlugin = defineUiPlugin("pdf", (container, { view }) => {
  const PdfViewer = view.lazy(() => import("./PdfPreview.vue"), "PdfPreview")

  invoke(container, {
    dependsOn: { preview: previewSdkKey },
    callback({ preview }, { effect }) {
      effect(() => preview.registerPreview({
        id: "pdf",
        viewer: PdfViewer,
        format: {
          defaultTitle: "PDF",
          payload: "url",
          mediaKind: "pdf",
          mimes: ["application/pdf"],
          extensions: ["pdf"],
        },
        markdown: false,
        comments: false,
      }))
    },
  })
})
