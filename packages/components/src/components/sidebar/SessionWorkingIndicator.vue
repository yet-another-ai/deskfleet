<script setup lang="ts">
import { Archive, Hand, ShieldCheck } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import type { SessionActivity } from "../../services/agent-conversation.ts"
import WorkingSpinner from "../common/WorkingSpinner.vue"

const props = withDefaults(defineProps<{ state?: SessionActivity | "archiving" | false; christmas?: boolean }>(), {
  state: "working",
  christmas: undefined,
})
const { t } = useI18n()
const label = computed(() => t(
  props.state === "archiving"
    ? "agent.archiving"
    : props.state === "permission"
      ? "agent.permissionRequired"
      : props.state === "question"
        ? "agent.questions.title"
        : "agent.working",
))
</script>

<template>
  <span
    class="inline-flex shrink-0 items-center"
    :class="state === 'permission' ? 'text-ui-warning' : 'text-ui-text-muted [.ui-nav-active_&]:text-current'"
    role="status"
    :title="label"
    :data-session-working="state"
  >
    <Archive v-if="state === 'archiving'" :size="14" :stroke-width="2" class="animate-pulse" aria-hidden="true" />
    <ShieldCheck v-else-if="state === 'permission'" :size="14" :stroke-width="2" class="animate-bounce" aria-hidden="true" />
    <Hand v-else-if="state === 'question'" :size="14" :stroke-width="2" class="animate-bounce" aria-hidden="true" />
    <WorkingSpinner v-else :size="14" :stroke-width="2" :christmas="christmas" />
    <span class="sr-only">{{ label }}</span>
  </span>
</template>
