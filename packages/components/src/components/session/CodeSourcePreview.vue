<script setup lang="ts">
import { Plus } from "@lucide/vue"
import { getActivePinia } from "pinia"
import { splitLines } from "shiki/core"
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { focusComposerInput, selectedCommentLineIndices, syncLineCommentAttachments, useLineCommentSelection } from "../../composables/useInlineComments.ts"
import { fileCodeLanguage, highlighter } from "../../services/code-highlight.ts"
import { countLines } from "../../services/composer-attachments.ts"
import type { PreviewCommentTarget } from "../../services/preview.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import UiScrollArea from "../common/UiScrollArea.vue"

const props = defineProps<{
  content: string
  filename?: string
  requestedLines?: { start: number; end: number }
  compact?: boolean
  commentTarget?: PreviewCommentTarget
}>()

const { t } = useI18n()
const agents = getActivePinia() ? useAgentSessionsStore() : undefined
const lineElement = ref<HTMLElement>()
const hoveredLine = ref<number | null>(null)
const root = useTemplateRef<HTMLElement>("root")
const fileLanguage = computed(() => props.filename ? fileCodeLanguage(props.filename) : undefined)
const lines = computed(() => splitLines(props.content, true).filter(([text]) => text).map(([text]) => ({
  text,
  ending: text.match(/\r?\n$/u)?.[0] ?? "",
})))
const highlightedLines = computed(() => {
  // Local previews may be large; keep them out of synchronous tokenization.
  if (!fileLanguage.value || props.content.length > 200_000) return undefined
  try {
    return highlighter.codeToTokens(props.content, {
      lang: fileLanguage.value,
      themes: { light: "github-light", dark: "github-dark" },
      defaultColor: false,
    }).tokens
  } catch {
    return undefined
  }
})

const canComment = computed(() => Boolean(props.commentTarget && agents))
const committedIndices = computed(() =>
  props.commentTarget && agents ? selectedCommentLineIndices(agents.draftAttachments[props.commentTarget.sessionId] ?? [], props.commentTarget.targetKey, lines.value.length) : new Set<number>(),
)
const { isLineSelected, isLineActive, onLinePointerDown, onLinePointerEnter, onLineClick } = useLineCommentSelection({
  enabled: canComment,
  lineCount: () => lines.value.length,
  committedIndices,
  resetSource: () => [props.commentTarget?.targetKey, props.content] as const,
  attachments: () => (props.commentTarget && agents ? agents.draftAttachments[props.commentTarget.sessionId] ?? [] : []),
  targetKey: () => props.commentTarget?.targetKey,
  root,
  findLine: (el, i) => el.querySelectorAll<HTMLElement>("[data-source-line-select]")[i],
  commitIndices(next) {
    const target = props.commentTarget
    if (!target || !agents) return
    agents.draftAttachments[target.sessionId] = syncLineCommentAttachments({
      current: agents.draftAttachments[target.sessionId] ?? [], targetKey: target.targetKey, lineCount: lines.value.length, indices: next,
      buildAttachment: (sel, id = crypto.randomUUID()) => {
        const range = sel.startIndex === sel.endIndex ? `L${sel.startIndex + 1}` : `L${sel.startIndex + 1}-L${sel.endIndex + 1}`, label = `${target.displayTitle} · ${range}`
        const text = [`@@ ${target.filePath ?? target.displayTitle} (${range}) @@`, ...lines.value.slice(sel.startIndex, sel.endIndex + 1).map(l => l.text.replace(/\r?\n$/u, ""))].join("\n")
        return { id, kind: "pasted_text", label, uri: `deskfleet://comment/source/${encodeURIComponent(label)}`, text, lines: countLines(text), comment: { kind: "lines", targetKey: target.targetKey, ...(target.window && { origin: { kind: "preview", window: target.window } }), ...sel } }
      },
    })
    if (next.size) focusComposerInput()
  },
})

const rowBg = (index: number) =>
  isLineActive(index)
    ? "bg-ui-accent/28"
    : isLineSelected(index)
      ? (hoveredLine.value === index ? "bg-ui-accent/22" : "bg-ui-accent/15")
      : hoveredLine.value === index
        ? "bg-ui-hover/50"
        : props.requestedLines && index + 1 >= props.requestedLines.start && index + 1 <= props.requestedLines.end && "bg-ui-hover"

async function scrollToRequestedLine(): Promise<void> {
  if (!props.requestedLines) return
  await nextTick()
  lineElement.value?.scrollIntoView({ block: "center" })
}

onMounted(() => { void scrollToRequestedLine() })
watch(() => [props.requestedLines?.start, props.requestedLines?.end, props.content] as const, () => {
  void scrollToRequestedLine()
})
</script>

<template>
  <UiScrollArea
    orientation="both"
    :fade-size="compact ? 'sm' : undefined"
    :class="compact ? 'max-h-[60vh]' : 'min-h-0 flex-1'"
  >
    <div ref="root" class="flex w-max min-w-full font-mono text-xs leading-5 tab-4" :class="compact ? 'py-2.5' : 'py-3'" @pointerleave="hoveredLine = null">
      <div v-if="canComment" class="flex shrink-0 flex-col select-none">
        <button v-for="(_, index) in lines" :key="index" type="button" data-source-line-select :data-line-selected="isLineSelected(index) ? 'true' : undefined" :data-comment-active="isLineActive(index) ? 'true' : undefined" :aria-label="t('panel.addLineComment', { line: index + 1 })" :aria-pressed="isLineSelected(index)" class="group/line relative flex h-5 min-w-14 cursor-pointer items-center justify-end border-0 bg-transparent pr-3 pl-7 font-inherit text-inherit leading-5 ui-motion focus-visible:bg-ui-hover focus-visible:outline-none" :class="[rowBg(index), isLineActive(index) ? 'shadow-[inset_3px_0_0_var(--ui-color-accent)]' : isLineSelected(index) && 'shadow-[inset_2px_0_0_var(--ui-color-accent)]']" @pointerdown="onLinePointerDown(index, $event)" @pointerenter="hoveredLine = index; onLinePointerEnter(index)" @click="onLineClick(index, $event)">
          <span class="pointer-events-none absolute left-1.5 top-1/2 inline-flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded bg-ui-action text-ui-action-text opacity-0 ui-motion group-hover/line:opacity-100 group-focus-visible/line:opacity-100" :class="(isLineSelected(index) || hoveredLine === index) && 'opacity-100'" aria-hidden="true"><Plus :size="11" :stroke-width="2.5" /></span>
          <span class="text-right text-ui-text-faint tabular-nums select-none" aria-hidden="true">{{ index + 1 }}</span>
        </button>
      </div>
      <pre class="m-0 min-w-0 flex-1 whitespace-pre select-text"><code class="block"><span
        v-for="(line, index) in lines"
        :key="index"
        :ref="index + 1 === requestedLines?.start ? (element: any) => { lineElement = element } : undefined"
        :data-line="index + 1"
        :data-line-selected="isLineSelected(index) ? 'true' : undefined"
        :data-comment-active="isLineActive(index) ? 'true' : undefined"
        class="block h-5 leading-5"
        :class="[canComment ? 'pr-4 pl-3' : [compact ? 'px-3' : 'px-4', 'code-line-static before:mr-3 before:inline-block before:min-w-8 before:text-right before:text-ui-text-faint before:tabular-nums before:select-none'], rowBg(index)]"
        @pointerenter="canComment && (hoveredLine = index)"
      ><template v-if="highlightedLines"><span v-for="(token, tokenIndex) in highlightedLines[index]" :key="tokenIndex" :style="token.htmlStyle">{{ token.content }}</span>{{ line.ending }}</template><template v-else>{{ line.text }}</template></span></code></pre>
    </div>
  </UiScrollArea>
</template>

<style scoped>
.code-line-static::before { content: attr(data-line); }
</style>
