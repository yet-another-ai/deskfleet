<script setup lang="ts">
import type { PreviewWindowPayload } from "../../sdk/preview.ts"
import AgentResourceViewer from "../../components/session/AgentResourceViewer.vue"
import PreviewViewer from "../../components/session/PreviewViewer.vue"

defineProps<{ request: PreviewWindowPayload }>()
</script>

<template>
  <PreviewViewer
    v-if="request.kind === 'preview'"
    v-bind="request.item"
    mode="tab"
    class="h-full rounded-none border-0"
  />
  <AgentResourceViewer
    v-else
    :request="request.item.request"
    :title="request.item.title"
    :source="request.item.source"
    mode="tab"
    class="h-full"
  />
</template>
