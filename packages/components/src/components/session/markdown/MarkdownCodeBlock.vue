<script setup lang="ts">
import { Check, Copy } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { textPageSize, useConversationText } from "../../../composables/useConversationText.ts"
import { useUiShell } from "../../../core/container.ts"
import { canHighlight, codeLanguageName } from "../../../services/code-highlight.ts"
import { resolveMarkdownCodePreview } from "../../../services/preview.ts"
import UiScrollArea from "../../common/UiScrollArea.vue"
import AgentTextWindow from "../AgentTextWindow.vue"
import MarkdownCodeTokens from "./MarkdownCodeTokens.vue"
import MarkdownHighlightedCode from "./MarkdownHighlightedCode.vue"
import MarkdownMathBlock from "./MarkdownMathBlock.vue"
import MarkdownPreviewBlockNode from "./MarkdownPreviewBlockNode.vue"

const props = withDefaults(defineProps<{
  node: { type?: unknown; code?: unknown; language?: unknown; loading?: boolean }
  indexKey?: string | number
  loading?: boolean
}>(), {
  indexKey: "",
  loading: false,
})

const { t } = useI18n()
const uiShell = useUiShell()
const rawInfo = computed(() => {
  const explicit = String(props.node.language ?? "").trim()
  if (explicit) return explicit.split(/\s+/u)[0] ?? ""
  return typeof props.node.type === "string" && props.node.type !== "code_block" ? props.node.type : ""
})
const language = computed(() => rawInfo.value.toLowerCase())
const rawCode = computed(() => String(props.node.code ?? ""))
const code = computed(() => rawCode.value.replace(/\n$/u, ""))
const { conversation } = useConversationText()
const large = computed(() => conversation && code.value.length > textPageSize)
const matchedPreview = computed(() => resolveMarkdownCodePreview(language.value, uiShell))
/** A fence whose info string is a Markdown filename is a generated document. */
const documentName = computed(() => /\.(?:md|markdown)$/iu.test(rawInfo.value) ? rawInfo.value : undefined)
const documentTitle = computed(() => {
  if (documentName.value) return documentName.value
  return /^#[ \t]+(.+)$/mu.exec(rawCode.value)?.[1]?.trim() || undefined
})
const isMarkdownDocument = computed(() => documentName.value !== undefined || ["markdown", "md", "gfm"].includes(language.value))
const isMath = computed(() => ["math", "latex", "tex", "katex"].includes(language.value))
const languageName = computed(() => codeLanguageName(language.value) ?? rawInfo.value)
const copyLabel = computed(() => t("common.copy"))
</script>

<template>
  <MarkdownPreviewBlockNode
    v-if="isMarkdownDocument"
    preview-id="markdown"
    :node="node"
    :index-key="indexKey"
    :loading="loading"
    :filename="documentName"
    :title="documentTitle"
  />
  <MarkdownPreviewBlockNode
    v-else-if="matchedPreview"
    :preview-id="matchedPreview.id"
    :node="node"
    :index-key="indexKey"
    :loading="loading"
  />
  <MarkdownMathBlock
    v-else-if="isMath"
    :content="rawCode"
  />
  <div v-else class="ui-code-block" data-code-block="">
    <div class="ui-code-header">
      <span v-if="languageName" class="ui-code-language">{{ languageName }}</span>
      <button
        type="button"
        class="ui-button-ghost ui-code-copy h-7 w-7 shrink-0 p-0"
        :data-code-copy="code"
        :aria-label="copyLabel"
        :title="copyLabel"
      >
        <Copy :size="14" data-icon-copy="" aria-hidden="true" />
        <Check :size="14" data-icon-check="" aria-hidden="true" />
      </button>
    </div>
    <UiScrollArea orientation="both" fade-size="sm">
      <AgentTextWindow v-if="large" format="code" :section="`code-${indexKey}`" :text="code" class="!overflow-visible print:whitespace-pre-wrap print:break-all">
        <template #code="{ visible }"><MarkdownHighlightedCode :code="visible" :language="language" /></template>
      </AgentTextWindow>
      <pre v-else-if="node.loading === false && canHighlight(language)" class="!overflow-visible"><code><MarkdownCodeTokens :code="code" :language="language" /></code></pre>
      <pre v-else class="!overflow-visible"><MarkdownHighlightedCode :code="code" :language="language" /></pre>
    </UiScrollArea>
  </div>
</template>
