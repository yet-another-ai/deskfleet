<script setup lang="ts">
import { computed, inject } from "vue"
import PreviewViewer from "../PreviewViewer.vue"
import { markdownHostKey } from "./context.ts"

const props = withDefaults(defineProps<{
  previewId: string
  node: { code?: unknown; loading?: boolean }
  indexKey?: string | number
  loading?: boolean
  /** Markdown filename parsed from the fence info string, used as the document title. */
  filename?: string
  /** Document title when the fence has no filename. */
  title?: string
}>(), {
  indexKey: "",
  loading: false,
})

const host = inject(markdownHostKey)
const blockId = host ? host.allocateDiagramId(`${props.previewId}:${String(props.indexKey || "0")}`) : "0"
const rawCode = computed(() => String(props.node.code ?? "").replace(/\n$/u, "").trim())
const isLoading = computed(() => Boolean(props.loading ?? props.node.loading))
</script>

<template>
  <PreviewViewer
    :kind="previewId"
    :text="rawCode"
    :filename="filename"
    :title="title"
    :source="{ itemId: `${previewId}-${blockId}` }"
    mode="inline"
    :loading="isLoading"
  />
</template>
