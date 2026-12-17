<script setup lang="ts">
import { DialogTitle } from "reka-ui"
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { Machine } from "@deskfleet/client/central"
import type { FileTarget, FileTransfer } from "@deskfleet/client/files"
import type { IncomingShare } from "@deskfleet/client/incoming-share"
import { Folder, HardDrive, MessageSquare } from "@lucide/vue"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"
import UiField from "../common/UiField.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import UiSelect from "../common/UiSelect.vue"
import ErrorNotice from "../common/ErrorNotice.vue"
import FolderPickerDialog from "../common/FolderPickerDialog.vue"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { fileSize } from "../../services/file-format.ts"
import { setPendingSessionShare } from "../../services/pending-session-share.ts"

const props = defineProps<{ share: IncomingShare }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const account = useAccountSession()!
const client = usePlatformClient()
const filesApi = client.files!

const teamId = ref(account.teamId.value ?? account.teams.value[0]?.id ?? "")
const machines = ref<Machine[]>([])
const machinesLoading = ref(false)
const machineError = shallowRef<unknown>()
const machineId = ref("")
const mode = ref<"session" | "machine">("session")
const sessions = ref<{ id: string; title: string }[]>([])
const sessionsLoading = ref(false)
const sessionError = shallowRef<unknown>()
const sessionId = ref("")
const message = ref("")
const destinationPath = ref("")
const pathLoading = ref(false)
const pathError = shallowRef<unknown>()
const pickerOpen = ref(false)
const pending = ref(false)
const error = shallowRef<unknown>()
const phase = ref<"choose" | "transferring" | "done">("choose")
const transfers = ref<FileTransfer[]>([])
const jobIds = ref<string[]>([])
let unsubscribeTransfers: (() => void) | undefined
let disposed = false
let handedOff = false
let discarded = false
let discardStarted = false

const teamOptions = computed(() => account.teams.value.map(team => ({ value: team.id, label: team.name })))
const machineOptions = computed(() => machines.value.map(machine => ({
  value: machine.id,
  label: `${machine.name}${machine.online ? "" : ` · ${t("machine.offline")}`}`,
})))
const machine = computed(() => machines.value.find(item => item.id === machineId.value))
const target = computed<FileTarget | undefined>(() => machine.value ? { kind: "machine", machineId: machine.value.id, teamId: machine.value.teamId } : undefined)
const sessionOptions = computed(() => sessions.value.map(session => ({ value: session.id, label: session.title })))
const defaultMessage = computed(() => {
  const names = props.share.files.map(file => file.name)
  const joined = names.length > 3 ? `${names.slice(0, 3).join(", ")} +${names.length - 3}` : names.join(", ")
  return t(names.length === 1 ? "share.defaultMessageOne" : "share.defaultMessageMany", { names: joined, count: names.length })
})
const canSend = computed(() => {
  if (pending.value || !machine.value || !machine.value.online) return false
  if (mode.value === "session") return !!sessionId.value && !sessionsLoading.value && !sessionError.value
  return !!destinationPath.value && !pathLoading.value && !pathError.value
})
const activeTransfers = computed(() => {
  const ids = new Set(jobIds.value)
  return transfers.value.filter(task => ids.has(task.id))
})
const allCompleted = computed(() => jobIds.value.length === props.share.files.length && allTerminal.value && activeTransfers.value.length > 0
  && activeTransfers.value.every(task => task.state === "completed"))
const allTerminal = computed(() => activeTransfers.value.length > 0
  && activeTransfers.value.every(task => !["queued", "preparing", "transferring"].includes(task.state)))
const transferActive = computed(() => phase.value === "transferring" && !allTerminal.value)
const transferProgress = (task: FileTransfer) => task.totalBytes ? Math.min(100, Math.floor(task.transferredBytes / task.totalBytes * 100)) : task.state === "completed" ? 100 : 0

watch(teamId, async (current) => {
  machineId.value = ""
  machines.value = []
  machineError.value = undefined
  if (!current) return
  machinesLoading.value = true
  try {
    const list = await account.central.machines(current)
    if (disposed) return
    machines.value = list
    const preferred = current === account.teamId.value ? account.machineId.value : undefined
    machineId.value = list.find(item => item.id === preferred)?.id ?? list.find(item => item.online)?.id ?? list[0]?.id ?? ""
  } catch (reason) {
    if (!disposed) machineError.value = reason
  } finally {
    if (!disposed) machinesLoading.value = false
  }
}, { immediate: true })

watch(machineId, () => {
  sessionId.value = ""
  sessions.value = []
  sessionError.value = undefined
  destinationPath.value = ""
  pathError.value = undefined
  if (!machine.value) return
  if (mode.value === "session") void loadSessions()
  else void loadDefaultPath()
})

watch(mode, (next) => {
  if (!machine.value) return
  if (next === "session" && !sessions.value.length && !sessionsLoading.value) void loadSessions()
  if (next === "machine" && !destinationPath.value && !pathLoading.value) void loadDefaultPath()
})

async function loadSessions(): Promise<void> {
  const current = machine.value
  if (!current) return
  sessionsLoading.value = true
  sessionError.value = undefined
  try {
    const list = await account.central.sessions(current.teamId, current.id)
    if (disposed) return
    sessions.value = list
      .filter(item => item.session.archiveState !== "archived" && item.session.archiveState !== "archiving"
        && item.session.lifecycle !== "deleting" && item.session.lifecycle !== "provision_failed")
      .sort((left, right) => (right.session.updatedAt ?? "").localeCompare(left.session.updatedAt ?? ""))
      .map(item => ({ id: item.session.id, title: item.session.title || t("share.untitled") }))
  } catch (reason) {
    if (!disposed) sessionError.value = reason
  } finally {
    if (!disposed) sessionsLoading.value = false
  }
}

async function loadDefaultPath(): Promise<void> {
  const currentTarget = target.value
  if (!currentTarget) return
  pathLoading.value = true
  pathError.value = undefined
  try {
    const listing = await filesApi.list(currentTarget)
    if (disposed) return
    destinationPath.value = listing.path
  } catch (reason) {
    if (!disposed) pathError.value = reason
  } finally {
    if (!disposed) pathLoading.value = false
  }
}

function browseDirectories(path?: string) {
  const current = machine.value
  if (!current) return Promise.reject(new Error(t("share.machineRequired")))
  return account.central.rpc(current.teamId, current.id, "directoryList", path === undefined ? {} : { path })
}

function onPathSelected(path: string): void {
  destinationPath.value = path
  pickerOpen.value = false
}

function applyTransfers(next: FileTransfer[]): void {
  transfers.value = next
  if (phase.value !== "transferring") return
  if (allCompleted.value) void finishMachineSend()
}

async function discardShare(): Promise<void> {
  if (discarded || discardStarted) return
  discarded = true
  discardStarted = true
  await client.incomingShare?.discard(props.share.id).catch(() => {})
}

async function finishMachineSend(): Promise<void> {
  if (phase.value === "done") return
  phase.value = "done"
  await discardShare()
}

async function sendMachine(): Promise<void> {
  const currentTarget = target.value
  if (!currentTarget || !canSend.value) return
  pending.value = true
  error.value = undefined
  phase.value = "transferring"
  unsubscribeTransfers?.()
  unsubscribeTransfers = filesApi.onChanged(applyTransfers)
  try {
    for (const file of props.share.files) {
      const id = await filesApi.enqueue({
        source: { target: { kind: "local" }, path: file.path },
        destination: { target: { ...currentTarget }, path: destinationPath.value },
        kind: "file",
      })
      if (disposed) return
      jobIds.value = [...jobIds.value, id]
    }
    applyTransfers(await filesApi.transfers())
  } catch (reason) {
    if (!disposed) error.value = reason
  } finally {
    if (!disposed) pending.value = false
  }
}

async function retryTransfer(task: FileTransfer, conflict: "rename" | "skip" | "replace"): Promise<void> {
  try { await filesApi.retry(task.id, conflict) } catch (reason) { error.value = reason }
}

async function sendSession(): Promise<void> {
  if (!canSend.value || !sessionId.value || !machine.value) return
  pending.value = true
  error.value = undefined
  try {
    const currentMachine = machine.value
    const session = sessionId.value
    if (account.teamId.value !== teamId.value) await account.selectTeam(teamId.value)
    setPendingSessionShare({
      shareId: props.share.id,
      teamId: currentMachine.teamId,
      machineId: currentMachine.id,
      sessionId: session,
      files: props.share.files,
      message: message.value.trim() || defaultMessage.value,
    })
    handedOff = true
    account.openSession(currentMachine.id, session)
    dialog.value?.close()
  } catch (reason) {
    if (!disposed) error.value = reason
  } finally {
    if (!disposed) pending.value = false
  }
}

function send(): void {
  if (pending.value || !canSend.value) return
  if (mode.value === "session") void sendSession()
  else void sendMachine()
}

function close(): void {
  dialog.value?.close()
}

function closed(): void {
  unsubscribeTransfers?.()
  if (!handedOff && phase.value === "choose") void discardShare()
  if (!disposed) emit("close")
}

onBeforeUnmount(() => {
  disposed = true
  unsubscribeTransfers?.()
})
</script>

<template>
  <UiDialog ref="dialog" class="w-[34rem]" :prevent-close="pending || transferActive" @close="closed">
    <DialogTitle class="ui-dialog-title">{{ t("share.title") }}</DialogTitle>
    <p class="m-0 mt-1 text-[13px] text-ui-text-muted">{{ t("share.description") }}</p>

    <div v-if="phase === 'choose'" class="mt-5 flex flex-col gap-4">
      <section :aria-label="t('share.files')">
        <UiScrollArea fade-size="sm" class="max-h-32 rounded-xl border border-ui-border bg-ui-canvas">
          <ul class="m-0 list-none divide-y divide-ui-border p-0">
            <li v-for="file in share.files" :key="file.id" class="flex items-center gap-2 px-3 py-2 text-sm">
              <Folder :size="15" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
              <span class="min-w-0 flex-1 truncate" :title="file.name">{{ file.name }}</span>
              <span class="shrink-0 text-xs tabular-nums text-ui-text-muted">{{ fileSize(file.size) }}</span>
            </li>
          </ul>
        </UiScrollArea>
      </section>

      <div class="grid gap-3 sm:grid-cols-2">
        <label class="flex min-w-0 flex-col gap-1.5 text-sm">
          <span>{{ t("share.team") }}</span>
          <UiSelect v-model="teamId" :options="teamOptions" :disabled="teamOptions.length <= 1 || pending" />
        </label>
        <label class="flex min-w-0 flex-col gap-1.5 text-sm">
          <span>{{ t("share.machine") }}</span>
          <UiSelect v-model="machineId" :options="machineOptions" :disabled="machinesLoading || pending || !machineOptions.length" :placeholder="t('share.chooseMachine')" />
        </label>
      </div>
      <ErrorNotice v-if="machineError" :error="machineError" />
      <p v-if="machinesLoading" role="status" class="m-0 text-[13px] text-ui-text-muted">{{ t("share.loadingMachines") }}</p>
      <p v-else-if="!machineOptions.length" class="m-0 text-[13px] text-ui-text-muted">{{ t("share.noMachines") }}</p>
      <p v-else-if="machine && !machine.online" class="m-0 rounded-xl border border-ui-warning/30 bg-ui-warning/8 px-3 py-2 text-[13px] text-ui-warning">{{ t("share.machineOffline") }}</p>

      <div class="flex gap-2" role="tablist" :aria-label="t('share.destination')">
        <UiButton type="button" :variant="mode === 'session' ? 'primary' : 'default'" :disabled="pending" data-share-mode="session" role="tab" :aria-selected="mode === 'session'" @click="mode = 'session'"><MessageSquare :size="15" aria-hidden="true" />{{ t("share.session") }}</UiButton>
        <UiButton type="button" :variant="mode === 'machine' ? 'primary' : 'default'" :disabled="pending" data-share-mode="machine" role="tab" :aria-selected="mode === 'machine'" @click="mode = 'machine'"><HardDrive :size="15" aria-hidden="true" />{{ t("share.machineFolder") }}</UiButton>
      </div>

      <div v-if="mode === 'session'" class="flex flex-col gap-3">
        <label class="flex min-w-0 flex-col gap-1.5 text-sm">
          <span>{{ t("share.session") }}</span>
          <UiSelect v-model="sessionId" :options="sessionOptions" searchable :disabled="!machine || machinesLoading || sessionsLoading || pending || !sessionOptions.length" :placeholder="t('share.chooseSession')" />
        </label>
        <p v-if="sessionsLoading" role="status" class="m-0 text-[13px] text-ui-text-muted">{{ t("share.loadingSessions") }}</p>
        <p v-else-if="machine && !sessionsLoading && !sessionError && !sessionOptions.length" class="m-0 text-[13px] text-ui-text-muted">{{ t("share.noSessions") }}</p>
        <ErrorNotice v-if="sessionError" :error="sessionError" />
        <UiField v-model="message" :label="t('share.message')" :hint="t('share.messageHint')" :placeholder="defaultMessage" :disabled="pending" maxlength="4000" />
      </div>

      <div v-else class="flex flex-col gap-2">
        <span class="text-sm">{{ t("share.destinationFolder") }}</span>
        <div class="flex min-w-0 items-center gap-2">
          <code class="min-w-0 flex-1 truncate rounded-lg border border-ui-border bg-ui-canvas px-3 py-2 text-xs" :title="destinationPath" data-share-path>{{ pathLoading ? t("share.loadingFolder") : destinationPath }}</code>
          <UiButton type="button" :disabled="!machine || machine.online === false || pathLoading || pending" data-share-change-folder @click="pickerOpen = true">{{ t("share.changeFolder") }}</UiButton>
        </div>
        <ErrorNotice v-if="pathError" :error="pathError" />
      </div>

      <ErrorNotice v-if="error" :error="error" />
      <div class="ui-dialog-actions">
        <UiButton type="button" :disabled="pending" @click="close">{{ t("catalog.cancel") }}</UiButton>
        <UiButton variant="primary" type="button" :loading="pending" :disabled="!canSend" data-share-send @click="send">{{ t("share.send") }}</UiButton>
      </div>
    </div>

    <div v-else class="mt-5 flex flex-col gap-4">
      <UiScrollArea fade-size="sm" class="max-h-56 rounded-xl border border-ui-border bg-ui-canvas">
        <ul class="m-0 list-none divide-y divide-ui-border p-0" :aria-label="t('files.queue')">
          <li v-for="task in activeTransfers" :key="task.id" class="flex flex-col gap-1 px-3 py-2 text-sm">
            <div class="flex min-w-0 items-center gap-2">
              <span class="min-w-0 flex-1 truncate">{{ task.name }}</span>
              <span class="shrink-0 text-xs tabular-nums" :class="task.state === 'failed' && 'text-ui-danger'">
                {{ task.state === "transferring" ? `${transferProgress(task)}%` : t(`files.state.${task.state}`) }}
              </span>
            </div>
            <p v-if="task.error" class="m-0 break-words text-xs text-ui-danger" role="alert">{{ task.error }}</p>
            <div v-if="task.state === 'conflict'" class="flex flex-wrap gap-2 pt-1">
              <UiButton type="button" size="sm" @click="retryTransfer(task, 'rename')">{{ t("files.keepBoth") }}</UiButton>
              <UiButton type="button" size="sm" @click="retryTransfer(task, 'skip')">{{ t("files.skip") }}</UiButton>
              <UiButton type="button" size="sm" variant="danger" @click="retryTransfer(task, 'replace')">{{ t("files.replace") }}</UiButton>
            </div>
          </li>
        </ul>
      </UiScrollArea>
      <p v-if="phase === 'done'" role="status" class="m-0 text-sm text-ui-text-muted">{{ t("share.sent") }}</p>
      <ErrorNotice v-if="error" :error="error" />
      <div class="ui-dialog-actions">
        <UiButton variant="primary" type="button" :disabled="transferActive" @click="close">{{ t("account.done") }}</UiButton>
      </div>
    </div>
  </UiDialog>
  <FolderPickerDialog v-if="pickerOpen && machine" :browse="browseDirectories" :initial-path="destinationPath || undefined" :machine-name="machine.name" @select="onPathSelected" @cancel="pickerOpen = false" />
</template>
