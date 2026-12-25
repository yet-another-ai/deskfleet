<script setup lang="ts">
import { defineComponent, h, onMounted, onUnmounted } from "vue"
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

const MarkdownPreviewDemo = defineComponent({
  name: "MarkdownPreviewStoryDemo",
  props: {
    sessionId: { type: String, required: true },
    width: { type: String, default: "100%" },
    seed: { type: Boolean, default: false },
    text: { type: String, default: sampleMarkdown },
    compact: { type: Boolean, default: false },
  },
  setup(props) {
    const target = makeTarget(props.sessionId)
    const comments = useInlineCommentsStore()

    onMounted(() => {
      comments.clearSession(props.sessionId)
      if (!props.seed) return
      const blocks = markdownBlockRanges(props.text)
      const first = comments.createThread(buildMarkdownBlockThreadInput({
        target,
        source: props.text,
        blocks,
        selection: { startIndex: 1, endIndex: 1 },
        body: "Mention the Split view shortcut here.",
      }))
      comments.markSubmitted(props.sessionId, [first.id])
      comments.addReply(props.sessionId, first.id, "Added Split view toggle note.", "agent")
      comments.createThread(buildMarkdownBlockThreadInput({
        target,
        source: props.text,
        blocks,
        selection: { startIndex: 2, endIndex: 2 },
        body: "Add a fallback example when `basePath` is omitted.",
      }))
    })

    onUnmounted(() => {
      comments.clearSession(props.sessionId)
    })

    return () => h("div", {
      class: "flex h-[520px] min-h-0 flex-row border border-ui-border bg-ui-canvas",
      style: { maxWidth: props.width },
    }, [
      h(MarkdownPreview, {
        text: props.text,
        compact: props.compact,
        commentTarget: target,
      }),
      h(InlineCommentRail, {
        sessionId: target.sessionId,
        targetKeys: [target.targetKey],
      }),
    ])
  },
})
</script>

<template>
  <Story title="Domain/Markdown & Diagrams/MarkdownPreview" :meta="{ layout: 'fullscreen' }" auto-props-disabled>
    <Variant title="With Side Rail Comments">
      <MarkdownPreviewDemo session-id="story-md-wide" seed width="920px" />
    </Variant>

    <Variant title="Empty Ready To Comment">
      <MarkdownPreviewDemo session-id="story-md-empty" :seed="false" width="760px" />
    </Variant>
  </Story>
</template>
