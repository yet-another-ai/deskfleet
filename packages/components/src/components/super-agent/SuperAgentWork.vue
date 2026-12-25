<script setup lang="ts">
import type { SuperAgentWork, SuperAgentWorkStatus } from "@deskfleet/client/super-agent"
import { ExternalLink } from "@lucide/vue"
import { useDocumentVisibility, useTimeoutFn, watchImmediate } from "@vueuse/core"
import { computed, ref, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/account-session-context.ts"
import { useConnectionResume } from "../../composables/useConnectionResume.ts"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"

const props = defineProps<{
  teamId?: string
  machineId?: string
  sessionId: string
  activity: string
  running: boolean
  archived?: boolean
}>()
const account = useAccountSession()
const { t } = useI18n()
const tasks = shallowRef<SuperAgentWork[]>([])
const error = shallowRef<unknown>()
const visibility = useDocumentVisibility()
const revision = ref(0)
const refresh = () => { revision.value++ }
useConnectionResume(refresh)
const { start, stop } = useTimeoutFn(refresh, 6000, { immediate: false })
const scope = computed(() => JSON.stringify([account?.account.value.serverUrl, account?.account.value.user?.id,
  props.teamId, props.machineId, props.sessionId]))
const closed = (status: SuperAgentWorkStatus) => status === "completed" || status === "stopped"
const counts = computed(() => {
  const map = new Map<SuperAgentWorkStatus, number>()
  for (const { status } of tasks.value) map.set(status, (map.get(status) ?? 0) + 1)
  return map
})
const machineName = (id: string) => account?.machines.value.find(machine => machine.id === id)?.name || id
const label = (status: SuperAgentWorkStatus) => t(`superAgent.work.status.${status}`)

// The coordinator can go idle while workers are still running. Schedule from
// completion so a slow machine never builds up a backlog of refreshes.
watchImmediate([scope, () => props.activity, () => props.archived, visibility, revision], async ([key], previous, onCleanup) => {
  stop()
  if (key !== previous?.[0] || visibility.value !== "visible") {
    tasks.value = []
    error.value = undefined
  }
  if (!account?.account.value.user?.id || !props.teamId || visibility.value !== "visible") return
  let current = true
  onCleanup(() => { current = false })
  try {
    const rows = props.machineId
      ? await account.central.superAgentWork(props.teamId, props.sessionId, props.machineId)
      : await account.central.superAgentWork(props.teamId, props.sessionId)
    if (!current) return
    tasks.value = rows
    error.value = undefined
    if (!props.archived && (props.running || rows.some(row => !closed(row.status)))) start()
  } catch (reason) {
    if (!current) return
    tasks.value = []
    error.value = reason
  }
})
</script>

<template>
  <ErrorNotice v-if="error" :error="error" :title="t('superAgent.work.readError')">
    <UiButton size="sm" @click="refresh">{{ t("errors.retry") }}</UiButton>
  </ErrorNotice>
  <details v-else-if="tasks.length" class="shrink-0 border-b border-ui-border px-4 text-xs text-ui-text" data-super-agent-work>
    <summary class="cursor-pointer py-2 leading-5 focus-visible:outline-2 focus-visible:outline-ui-accent">
      <strong class="font-medium">{{ t("superAgent.work.tasks", { n: tasks.length }) }}</strong>
      <span aria-live="polite" aria-atomic="true">
        <span v-for="[status, count] in counts" :key="status" class="ml-3 inline-block"
          :class="status === 'needs_you' ? 'font-semibold text-ui-accent' : 'text-ui-text-muted'">
          {{ label(status) }} · {{ count }}
        </span>
      </span>
    </summary>
    <ul class="m-0 max-h-[30dvh] list-none overflow-y-auto p-0 pb-2" role="list">
      <li v-for="task in tasks" :key="task.objectiveId ?? task.workers[0]?.requestId" class="min-w-0 border-t border-ui-border py-2">
        <div class="flex items-start justify-between gap-2">
          <strong class="min-w-0 break-words font-medium">{{ task.title || t('superAgent.untitled') }}</strong>
          <span class="shrink-0" :class="task.status === 'needs_you' ? 'font-semibold text-ui-accent' : 'text-ui-text-muted'">{{ label(task.status) }}</span>
        </div>
        <ul class="m-0 mt-1 list-none border-l border-ui-border pl-3" role="list" :aria-label="t('superAgent.work.workers')">
          <li v-for="worker in task.workers" :key="worker.requestId ?? worker.key" class="flex min-h-6 flex-wrap items-center gap-x-2 text-ui-text-muted">
            <span class="break-all">{{ t(`superAgent.work.role.${worker.role}`) }}{{ worker.key ? ' · ' + worker.key : '' }}</span>
            <span v-if="worker.inputKind" class="font-medium text-ui-accent">{{ t(`superAgent.work.input.${worker.inputKind}`) }}</span>
            <span v-else-if="task.objectiveId">{{ label(worker.status) }}</span>
            <button v-if="worker.machineId && worker.sessionId" type="button"
              class="inline-flex min-h-6 items-center gap-1 border-none bg-transparent p-0 text-left text-ui-accent hover:underline focus-visible:outline-2 focus-visible:outline-ui-accent"
              @click="account?.openSession(worker.machineId, worker.sessionId)">
              <span class="break-all">{{ t("superAgent.work.open", { machine: machineName(worker.machineId) }) }}</span>
              <ExternalLink class="shrink-0" :size="12" aria-hidden="true" />
            </button>
          </li>
        </ul>
      </li>
    </ul>
  </details>
</template>
