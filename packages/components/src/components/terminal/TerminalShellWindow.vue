<script setup lang="ts">
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import LiveTerminal from "./LiveTerminal.vue"

const props = withDefaults(defineProps<{ terminalId: string; opening?: boolean; active?: boolean }>(), { active: true })
const emit = defineEmits<{ title: [title: string] }>()
const { t } = useI18n()
const agents = useAgentSessionsStore()
const fleet = useFleetStore()
const readOnly = computed(() => {
  const location = fleet.findTerminal(props.terminalId)
  if (!location?.session) return false
  const archiveState = agents.sessions[location.session.id]?.archiveState ?? location.session.archiveState
  return archiveState !== undefined && archiveState !== "active"
})
</script>

<template>
  <div v-if="opening" class="h-full bg-ui-terminal p-3 text-sm text-white/75" role="status">{{ t("terminal.connecting") }}</div>
  <LiveTerminal v-else class="h-full" :terminal-id="terminalId" :read-only="readOnly" :active="active" @title="emit('title', $event)" />
</template>
