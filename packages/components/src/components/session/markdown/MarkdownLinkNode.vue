<script setup lang="ts">
import { parseSessionReferenceUri } from "@deskfleet/protocol/session-reference"
import { computed } from "vue"
import { isFileResource } from "../../../services/agent-resources.ts"
import SessionRefChip from "../SessionRefChip.vue"

const props = defineProps<{
  node: { href?: unknown; text?: unknown; title?: string | null }
}>()

const href = computed(() => String(props.node.href ?? ""))
const text = computed(() => String(props.node.text ?? ""))
const sessionTarget = computed(() => parseSessionReferenceUri(href.value))
const isResource = computed(() => !sessionTarget.value && isFileResource(href.value))
const isExternalHttp = computed(() => /^https?:/iu.test(href.value))
</script>

<template>
  <SessionRefChip
    v-if="sessionTarget"
    :target="sessionTarget"
    :fallback-title="text"
  />
  <a
    v-else-if="isResource"
    href="#"
    :data-resource-link="href"
    :title="node.title || undefined"
  >{{ text }}</a>
  <a
    v-else
    :href="href"
    :target="isExternalHttp ? '_blank' : undefined"
    :rel="isExternalHttp ? 'noopener noreferrer' : undefined"
    :title="node.title || undefined"
  >{{ text }}</a>
</template>
