import { invoke } from "injeca"
import { i18n } from "../../i18n/index.ts"
import { defineUiPlugin, previewSdkKey } from "../../sdk/index.ts"
import MermaidPreview from "./MermaidPreview.vue"
import { normalizeMermaidCommentToLlmContent } from "./mermaid-comments.ts"

export const mermaidUiPlugin = defineUiPlugin("mermaid", (container, { view }) => {
  const MermaidViewer = view(MermaidPreview)

  invoke(container, {
    dependsOn: { preview: previewSdkKey },
    callback({ preview }, { effect }) {
      effect(() => preview.registerPreview({
        id: "mermaid",
        viewer: MermaidViewer,
        format: {
          defaultTitle: () => i18n.global.t("mermaid.title"),
          payload: "text",
          extensions: ["mmd", "mermaid"],
          includeSourceView: true,
          pannable: true,
        },
        markdown: {
          codeLanguages: ["mermaid"],
        },
        comments: {
          selection: "region",
          normalizeToLlmContent: normalizeMermaidCommentToLlmContent,
        },
      }))
    },
  })
})
