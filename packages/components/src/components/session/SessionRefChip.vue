<script setup lang="ts">
import type { SessionRefTarget } from "@deskfleet/protocol/session-reference"
import { Archive, Orbit, Unplug } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { useSessionReference } from "../../composables/useSessionReference.ts"
import ProviderIcon from "../common/ProviderIcon.vue"
import SessionWorkingIndicator from "../sidebar/SessionWorkingIndicator.vue"

const props = defineProps<{ target: SessionRefTarget; fallbackTitle?: string }>()
const { t } = useI18n()
const { state, open } = useSessionReference(() => props.target, () => props.fallbackTitle)

const tooltip = computed(() => {
  const info = state.value
  const place = [info.machineName, info.workspaceName].filter(Boolean).join(" / ")
  let status = ""
  if (info.offline) status = t("machine.offline")
  else if (info.archiveState === "archived") status = t("agent.archivedBadge")
  return [info.title, place, status].filter(Boolean).join(" · ")
})
</script>

<template>
  <span data-session-ref-chip :data-session-ref-kind="target.kind" :data-session-ref-id="target.sessionId" :data-session-ref-machine="state.machineId || undefined" class="inline-flex max-w-full align-baseline items-center overflow-hidden rounded-md border border-ui-border bg-ui-surface text-[0.875em] leading-snug text-ui-text" :class="!state.canOpen && 'opacity-70'">
    <button type="button" data-session-ref-open class="inline-flex min-w-0 max-w-full flex-1 items-center gap-1.5 px-2 py-0.5 text-left text-ui-text ui-motion" :class="state.canOpen ? 'cursor-pointer hover:bg-ui-hover hover:text-ui-accent' : 'cursor-default'" :disabled="!state.canOpen" :title="tooltip" @click="open" @auxclick="e => e.button === 1 && open(e)">
      <Orbit v-if="target.kind === 'owner_agent'" :size="13" :stroke-width="1.9" class="shrink-0 text-ui-accent" aria-hidden="true" />
      <ProviderIcon v-else :icon="state.providerIcon" :template="state.providerTemplate" :size="13" class="text-ui-accent" />
      <span class="min-w-0 max-w-56 truncate font-medium">{{ state.title }}</span>
      <span v-if="state.isCrossMachine && state.machineName" class="shrink-0 text-xs text-ui-text-muted">{{ state.machineName }}</span>
      <SessionWorkingIndicator v-if="state.working" :state="state.working" />
      <Archive v-else-if="state.archiveState === 'archived'" :size="12" :stroke-width="1.9" class="shrink-0 text-ui-text-muted" :aria-label="t('agent.archivedBadge')" />
      <Unplug v-if="state.offline" :size="12" :stroke-width="1.9" class="shrink-0 text-ui-warning" :aria-label="t('machine.offline')" />
    </button>
  </span>
</template>
