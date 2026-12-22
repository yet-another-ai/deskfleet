import type { Meta, StoryObj } from "@storybook/vue3-vite"
import { onMounted } from "vue"
import { buildMarkdownBlockThreadInput } from "../../services/inline-comments.ts"
import { markdownBlockRanges } from "../../services/markdown-blocks.ts"
import type { PreviewCommentTarget } from "../../services/preview.ts"
import { useInlineCommentsStore } from "../../stores/inline-comments.ts"
import InlineCommentRail from "../common/InlineCommentRail.vue"
import MarkdownPreview from "./MarkdownPreview.vue"

const sampleMarkdown = [
  "# File Preview Architecture",
  "",
  "DeskFleet opens Markdown files in **source view** by default and lets you toggle rendered preview from the top bar.",
  "",
  "Relative images and links resolve on the target machine via `basePath` so documentation stays portable across worktrees.",
  "",
  "| Format | Default View | Relative Assets |",
  "| :--- | :--- | :--- |",
  "| Markdown (`.md`) | Highlighted Source | Resolved via `basePath` |",
  "| HTML (`.html`) | Highlighted Source | Sandboxed iframe |",
].join("\n")

const makeTarget = (sessionId: string): PreviewCommentTarget => ({
  sessionId,
  targetKey: `story:${sessionId}:markdown`,
  displayTitle: "preview-guide.md",
  filePath: "docs/guide/preview-guide.md",
})

const meta = {
  title: "Domain/Markdown & Diagrams/MarkdownPreview",
  component: MarkdownPreview,
  tags: ["autodocs"],
  parameters: { layout: "fullscreen" },
  args: {
    text: sampleMarkdown,
    compact: false,
  },
} satisfies Meta<typeof MarkdownPreview>

export default meta
type Story = StoryObj<typeof meta>

function seededRender(sessionId: string, options: { width?: string; seed?: boolean } = {}) {
  return (args: { text: string; compact?: boolean }) => ({
    components: { InlineCommentRail, MarkdownPreview },
    setup() {
      const target = makeTarget(sessionId)
      const comments = useInlineCommentsStore()
      onMounted(() => {
        comments.clearSession(sessionId)
        if (!options.seed) return
        const blocks = markdownBlockRanges(args.text)
        const first = comments.createThread(buildMarkdownBlockThreadInput({
          target,
          source: args.text,
          blocks,
          selection: { startIndex: 1, endIndex: 1 },
          body: "Mention the Split view shortcut here.",
        }))
        comments.markSubmitted(sessionId, [first.id])
        comments.addReply(sessionId, first.id, "Added Split view toggle note.", "agent")
        comments.createThread(buildMarkdownBlockThreadInput({
          target,
          source: args.text,
          blocks,
          selection: { startIndex: 2, endIndex: 2 },
          body: "Add a fallback example when `basePath` is omitted.",
        }))
      })
      return { args, target, compact: args.compact, width: options.width ?? "100%" }
    },
    template: `
      <div class="flex h-[520px] min-h-0 flex-row border border-ui-border bg-ui-canvas" :style="{ maxWidth: width }">
        <MarkdownPreview v-bind="args" :compact="compact" :comment-target="target" />
        <InlineCommentRail :session-id="target.sessionId" :target-keys="[target.targetKey]" />
      </div>
    `,
  })
}

export const WithSideRailComments: Story = {
  render: seededRender("story-md-wide", { seed: true, width: "920px" }),
}

export const EmptyReadyToComment: Story = {
  render: seededRender("story-md-empty", { seed: false, width: "760px" }),
}
