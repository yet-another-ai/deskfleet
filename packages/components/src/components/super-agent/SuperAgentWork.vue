<script setup lang="ts">
import type { StopSuperAgentWork, SuperAgentWork, SuperAgentWorkStatus } from "@deskfleet/client/super-agent"
import { ExternalLink, RefreshCw, CircleCheck, CircleDot, CircleAlert, CircleDashed, ClipboardCheck, CircleStop } from "@lucide/vue"
import { useDocumentVisibility, useTimeoutFn, watchImmediate } from "@vueuse/core"
import { computed, inject, ref, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import { routerKey } from "vue-router"
import { useAccountSession } from "../../composables/account-session-context.ts"
import { useConnectionResume } from "../../composables/useConnectionResume.ts"
import { router as appRouter } from "../../router/index.ts"
import { pushMachineRoute } from "../../services/workspace-agent-navigation.ts"
import ConfirmDialog from "../common/ConfirmDialog.vue"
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
const emit = defineEmits<{ follow: [prompt: string] }>()
const account = useAccountSession()
const activeRouter = inject(routerKey, undefined) ?? appRouter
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
const closed = (status: SuperAgentWorkStatus) => ["completed", "reported", "unverified", "stopped"].includes(status)
const attention = (status: SuperAgentWorkStatus) => ["needs_you", "stopping", "blocked", "unavailable"].includes(status)
const icons = {
  needs_you: CircleAlert, unavailable: CircleAlert, blocked: CircleAlert, stopping: CircleStop,
  unverified: CircleAlert, reported: ClipboardCheck, completed: CircleCheck, stopped: CircleStop,
  planned: CircleDashed, waiting: CircleDashed, reviewing: CircleDot, working: CircleDot,
}
const chosen = shallowRef<SuperAgentWork>()
const actionError = shallowRef<unknown>()
const resuming = new Map<string, number>()
function stopTarget(task: SuperAgentWork): StopSuperAgentWork | undefined {
  if (closed(task.status)) return
  if (task.objectiveId && task.revision) return { kind: "objective", objectiveId: task.objectiveId, revision: task.revision }
  const requestId = task.workers[0]?.requestId
  if (!task.objectiveId && requestId) return { kind: "assignment", requestId }
}
async function stopChosen() {
  const target = chosen.value && stopTarget(chosen.value)
  if (!target || !props.teamId || !account || props.archived) return
  const key = scope.value
  await account.central.stopSuperAgentWork(props.teamId, props.sessionId, target, props.machineId)
  if (key === scope.value) {
    resuming.set(JSON.stringify(target), Date.now())
    refresh()
  }
}
// Reconnect may repeat an already fenced cancellation. The server rejects a
// stale goal revision and will never initiate a new stop from this path.
async function resumeStop(task: SuperAgentWork) {
  const target = stopTarget(task)
  if (!target || !props.teamId || !account || props.archived) return
  const id = JSON.stringify(target)
  if (Date.now() - (resuming.get(id) ?? -Infinity) < 30_000) return
  const key = scope.value
  resuming.set(id, Date.now())
  try {
    await account.central.stopSuperAgentWork(props.teamId, props.sessionId, { ...target, resumeOnly: true }, props.machineId)
    if (key === scope.value) refresh()
  } catch (reason) {
    if (key === scope.value) actionError.value = reason
  }
}
function follow(task: SuperAgentWork) {
  const worker = task.workers[0]
  const id = task.objectiveId ?? worker?.requestId
  if (id) emit("follow", t("superAgent.work.followPrompt", { id }))
}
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
    chosen.value = undefined
    resuming.clear()
    actionError.value = undefined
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
    const pending = rows.filter(row => row.status === "stopping" || row.workers.some(worker => worker.status === "stopping"))
    if (!pending.length) actionError.value = undefined
    for (const task of pending) void resumeStop(task)
    error.value = undefined
    if (!props.archived && (props.running || rows.some(row => !closed(row.status)))) start()
  } catch (reason) {
    if (!current) return
    tasks.value = []
    error.value = reason
    if (!props.archived) start()
  }
})
</script>

<template>
  <ErrorNotice v-if="error" :error="error" :title="t('superAgent.work.readError')">
    <UiButton size="sm" @click="refresh">{{ t("errors.retry") }}</UiButton>
  </ErrorNotice>
  <details v-else-if="tasks.length" :open="tasks.some(task => attention(task.status))" class="shrink-0 border-b border-ui-border px-4 text-xs text-ui-text" data-super-agent-work>
    <summary class="cursor-pointer py-2 leading-5 focus-visible:outline-2 focus-visible:outline-ui-accent">
      <strong class="font-medium">{{ t("superAgent.work.tasks", { n: tasks.length }) }}</strong>
      <span aria-live="polite" aria-atomic="true">
        <span v-for="[status, count] in counts" :key="status" class="ml-3 inline-block"
          :class="status === 'needs_you' ? 'font-semibold text-ui-accent' : 'text-ui-text-muted'">
          {{ label(status) }} · {{ count }}
        </span>
      </span>
    </summary>
    <ErrorNotice v-if="actionError" :error="actionError" :title="t('superAgent.work.stopError')" />
    <ul class="m-0 max-h-[36dvh] list-none overflow-y-auto p-0 pb-2" role="list">
      <li v-for="task in tasks" :key="task.objectiveId ?? task.workers[0]?.requestId" class="min-w-0 border-t border-ui-border py-2">
        <div class="flex items-start justify-between gap-2">
          <component :is="icons[task.status]" :size="15" class="mt-0.5 shrink-0" :class="attention(task.status) ? 'text-ui-accent' : 'text-ui-text-muted'" aria-hidden="true" />
          <strong class="min-w-0 flex-1 break-words font-medium">{{ task.title || t('superAgent.untitled') }}</strong>
          <span class="shrink-0" :class="task.status === 'needs_you' ? 'font-semibold text-ui-accent' : 'text-ui-text-muted'">{{ label(task.status) }}</span>
        </div>
        <p v-if="task.status === 'blocked' && task.blocker" class="my-1 ml-5 break-words text-ui-text-muted">{{ task.blocker }}</p>
        <p v-else-if="['reported', 'unverified', 'unavailable', 'stopping', 'blocked'].includes(task.status)" class="my-1 ml-5 text-ui-text-muted">
          {{ t(`superAgent.work.hint.${task.status}`) }}
        </p>
        <ul class="m-0 mt-1 list-none border-l border-ui-border pl-3" role="list" :aria-label="t('superAgent.work.workers')">
          <li v-for="worker in task.workers" :key="worker.requestId ?? worker.key" class="flex min-h-6 flex-wrap items-center gap-x-2 text-ui-text-muted">
            <span class="break-all">{{ t(`superAgent.work.role.${worker.role}`) }}{{ worker.key ? ' · ' + worker.key : '' }}</span>
            <span v-if="worker.inputKind" class="font-medium text-ui-accent">{{ t(`superAgent.work.input.${worker.inputKind}`) }}</span>
            <span v-else-if="task.objectiveId">{{ label(worker.status) }}</span>
            <button v-if="worker.machineId && worker.sessionId" type="button"
              class="inline-flex min-h-6 items-center gap-1 border-none bg-transparent p-0 text-left text-ui-accent hover:underline focus-visible:outline-2 focus-visible:outline-ui-accent"
              @click="pushMachineRoute(activeRouter, account, worker.machineId, { name: 'session', params: { sessionId: worker.sessionId } })">
              <span class="break-all">{{ t("superAgent.work.open", { machine: machineName(worker.machineId) }) }}</span>
              <ExternalLink class="shrink-0" :size="12" aria-hidden="true" />
            </button>
          </li>
        </ul>
        <div v-if="!archived && (task.objectiveId || task.workers[0]?.requestId)" class="mt-1 flex flex-wrap items-center gap-1 pl-4">
          <UiButton v-if="task.status !== 'stopping'" size="sm" variant="ghost" data-work-follow @click="follow(task)">
            {{ t("superAgent.work.follow") }}
          </UiButton>
          <UiButton v-if="stopTarget(task) && task.status !== 'stopping'" size="sm" variant="ghost" data-work-stop @click="chosen = task">
            {{ t("superAgent.work.stop") }}
          </UiButton>
          <UiButton v-if="attention(task.status)" size="sm" variant="ghost" @click="resuming.clear(); refresh()">
            <RefreshCw :size="12" aria-hidden="true" />{{ t("superAgent.work.refresh") }}
          </UiButton>
        </div>
      </li>
    </ul>
  </details>
  <ConfirmDialog v-if="chosen" :title="t('superAgent.work.stop')" :description="t('superAgent.work.stopDescription', { title: chosen.title })"
    :confirm-label="t('superAgent.work.stop')" :confirm="stopChosen" @close="chosen = undefined" />
</template>
