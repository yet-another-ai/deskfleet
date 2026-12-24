<script setup lang="ts">
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import type { SessionUnreadKind } from "../../services/agent-conversation.ts"

const props = withDefaults(defineProps<{ kind?: SessionUnreadKind }>(), {
  kind: "completed",
})
const { t } = useI18n()
const label = computed(() => t(props.kind === "manual" ? "agent.markedUnread" : "agent.unread"))
</script>

<template>
  <span class="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center" role="status" :title="label" :data-session-unread="kind">
    <span
      v-if="kind === 'manual'"
      class="relative inline-block h-2 w-2 shrink-0 rounded-full border-2 border-current bg-transparent ui-pop-in text-ui-accent"
      aria-hidden="true"
    />
    <span
      v-else
      class="relative inline-block h-2 w-2 shrink-0 rounded-full bg-current ui-pop-in text-ui-accent"
      aria-hidden="true"
    />
    <span class="sr-only">{{ label }}</span>
  </span>
</template>
