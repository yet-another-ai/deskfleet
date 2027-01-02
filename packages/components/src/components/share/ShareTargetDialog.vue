<script setup lang="ts">
import { createReusableTemplate, useMediaQuery } from "@vueuse/core"
import { ArrowLeft, Check, ChevronRight, Files, HardDrive, MessageSquare, Monitor, Unplug } from "@lucide/vue"
import { DialogTitle } from "reka-ui"
import { computed, inject, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { routerKey } from "vue-router"
import type { Machine } from "@deskfleet/client/central"
import type { FileConflict, FileTarget, FileTransfer } from "@deskfleet/client/files"
import type { IncomingShare } from "@deskfleet/client/incoming-share"
import BottomSheet from "../common/BottomSheet.vue"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"
import UiDropdownMenu from "../common/UiDropdownMenu.vue"
import UiField from "../common/UiField.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import { UiMenuLabel, UiMenuRadioGroup, UiMenuRadioItem } from "../common/ui-menu.ts"
import FileTransferRow from "../files/FileTransferRow.vue"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { router as appRouter } from "../../router/index.ts"
import { incomingShareApiKey, useOptionalPluginService } from "../../sdk/index.ts"
import { pushMachineRoute } from "../../services/workspace-agent-navigation.ts"
import { fileSize } from "../../services/file-format.ts"
import { TERMINAL_FILE_TRANSFER_STATES } from "../../services/file-transfer.ts"
import {
  setPendingSessionShare,
  trackIncomingShareTransfers,
  type ShareSessionGroup,
  type ShareSessionTarget,
} from "../../services/incoming-share.ts"
import ShareSessionPicker from "./ShareSessionPicker.vue"

type Screen = "landing" | "machine" | "session" | "sending"

const props = defineProps<{ share: IncomingShare }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const activeRouter = inject(routerKey, undefined) ?? appRouter
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const account = useAccountSession()!
const client = usePlatformClient()
const incomingShare = useOptionalPluginService(incomingShareApiKey)
const filesApi = client.files!
const compactViewport = useMediaQuery("(max-width: 639.9px)")
const useDrawer = computed(() => client.mobile === true || compactViewport.value)
const drawerOpen = ref(true)
const [DefineBody, ReuseBody] = createReusableTemplate()

const screen = ref<Screen>("landing")
const teamId = ref(account.teamId.value ?? account.teams.value[0]?.id ?? "")
const machines = ref<Machine[]>([])
const machinesLoading = ref(false)
const machineError = shallowRef<unknown>()
const machineId = ref("")
const sessionGroups = ref<ShareSessionGroup[]>([])
const sessionsLoading = ref(false)
const sessionError = shallowRef<unknown>()
const selectedTarget = ref<ShareSessionTarget | undefined>()
const message = ref("")
const destinationPath = ref("")
const pathLoading = ref(false)
const pathError = shallowRef<unknown>()
const pending = ref(false)
const transferBusy = ref(false)
const enqueueFailed = ref(false)
const error = shallowRef<unknown>()
const transfers = ref<FileTransfer[]>([])
const jobIds = ref<string[]>([])
const machineNameForTransfer = ref("")
let unsubscribeTransfers: (() => void) | undefined
let transferSeq = 0
let disposed = false
let settled = false
let machinesLoad: { teamId: string; promise: Promise<Machine[]> } | undefined
let sessionsLoadedTeam: string | undefined
let sessionsLoadId = 0

const machine = computed(() => machines.value.find(item => item.id === machineId.value))
const target = computed<FileTarget | undefined>(() => machine.value ? { kind: "machine", machineId: machine.value.id, teamId: machine.value.teamId } : undefined)
const selectedSession = computed(() => {
  const chosen = selectedTarget.value
  if (!chosen) return undefined
  const group = sessionGroups.value.find(item => item.machineId === chosen.machineId)
  const session = group?.sessions.find(item => item.id === chosen.sessionId)
  return group && session ? { ...session, machineId: group.machineId, online: group.online } : undefined
})
const totalSize = computed(() => props.share.files.reduce((sum, file) => sum + file.size, 0))
const filePreview = computed(() => {
  const names = props.share.files.map(file => file.name)
  return names.length > 2 ? `${names.slice(0, 2).join(", ")} +${names.length - 2}` : names.join(", ")
})
const fileCountLabel = computed(() => t(props.share.files.length === 1 ? "share.fileCountOne" : "share.fileCountMany", { count: props.share.files.length }))
const activeTransfers = computed(() => {
  const ids = new Set(jobIds.value)
  return transfers.value.filter(task => ids.has(task.id))
})
const hasConflict = computed(() => activeTransfers.value.some(task => task.state === "conflict"))
const allEnqueuedTerminal = computed(() =>
  jobIds.value.length > 0
  && activeTransfers.value.length === jobIds.value.length
  && activeTransfers.value.every(task => TERMINAL_FILE_TRANSFER_STATES.has(task.state)),
)
const allTerminal = computed(() =>
  (enqueueFailed.value && jobIds.value.length === 0)
  || ((jobIds.value.length === props.share.files.length || enqueueFailed.value) && allEnqueuedTerminal.value),
)
const allCompleted = computed(() =>
  !enqueueFailed.value
  && jobIds.value.length === props.share.files.length
  && allEnqueuedTerminal.value
  && activeTransfers.value.every(task => task.state === "completed"),
)
const transferActive = computed(() => screen.value === "sending" && !allTerminal.value)
const canSend = computed(() => {
  if (pending.value) return false
  if (screen.value === "machine") return !!machine.value?.online && !!destinationPath.value && !pathLoading.value && !pathError.value
  if (screen.value === "session") return !!selectedSession.value?.online && !sessionsLoading.value && !sessionError.value
  return false
})
const heading = computed(() => {
  if (screen.value === "machine") return t("share.sendToMachine")
  if (screen.value === "session") return t("share.attachToSession")
  if (screen.value === "sending") return t("share.sendingTo", { machine: machineNameForTransfer.value || machine.value?.name || "" })
  return t("share.title")
})
// Never trap mobile users when enqueue fails or a file needs conflict resolution.
const preventClose = computed(() => pending.value || (client.mobile === true && transferActive.value && !enqueueFailed.value && !hasConflict.value))

async function fetchMachinesForTeam(current: string): Promise<Machine[]> {
  if (machinesLoad?.teamId === current) return machinesLoad.promise
  const promise = account.central.machines(current)
  machinesLoad = { teamId: current, promise }
  try {
    return await promise
  } finally {
    if (machinesLoad?.promise === promise) machinesLoad = undefined
  }
}

watch(teamId, async (current) => {
  machineId.value = ""
  machines.value = []
  machineError.value = undefined
  selectedTarget.value = undefined
  sessionGroups.value = []
  sessionError.value = undefined
  sessionsLoadedTeam = undefined
  sessionsLoadId++
  sessionsLoading.value = false
  destinationPath.value = ""
  pathError.value = undefined
  if (!current) return
  machinesLoading.value = true
  try {
    const list = await fetchMachinesForTeam(current)
    if (disposed || teamId.value !== current) return
    machines.value = list
    const preferred = current === account.teamId.value ? account.machineId.value : undefined
    machineId.value = list.find(item => item.id === preferred)?.id ?? list.find(item => item.online)?.id ?? list[0]?.id ?? ""
  } catch (reason) {
    if (!disposed && teamId.value === current) machineError.value = reason
  } finally {
    if (!disposed && teamId.value === current) machinesLoading.value = false
  }
  if (!disposed && current === teamId.value && screen.value === "session") void loadSessionGroups()
}, { immediate: true })

watch(machineId, () => {
  destinationPath.value = ""
  pathError.value = undefined
  if (screen.value === "machine" && machine.value?.online) void loadDefaultPath()
})

watch(screen, (next) => {
  error.value = undefined
  if (next === "machine" && machine.value?.online && !destinationPath.value && !pathLoading.value) void loadDefaultPath()
  if (next === "session") void loadSessionGroups()
})

async function loadDefaultPath(): Promise<void> {
  const currentTarget = target.value
  const currentMachineId = machineId.value
  if (!currentTarget || !machine.value?.online) return
  pathLoading.value = true
  pathError.value = undefined
  try {
    const listing = await filesApi.list({ ...currentTarget })
    if (!disposed && machineId.value === currentMachineId) destinationPath.value = listing.path
  } catch (reason) {
    if (!disposed && machineId.value === currentMachineId) pathError.value = reason
  } finally {
    if (!disposed && machineId.value === currentMachineId) pathLoading.value = false
  }
}

async function loadSessionGroups(): Promise<void> {
  const currentTeam = teamId.value
  if (!currentTeam || (sessionsLoadedTeam === currentTeam && !sessionError.value) || sessionsLoading.value) return
  const loadId = ++sessionsLoadId
  sessionsLoading.value = true
  sessionError.value = undefined
  const failures: unknown[] = []
  try {
    const list = machines.value.length ? machines.value : await fetchMachinesForTeam(currentTeam)
    if (disposed || loadId !== sessionsLoadId) return
    const online = list.filter(item => item.online)
    const groups = await Promise.all(list.map(async (item): Promise<ShareSessionGroup> => {
      if (!item.online) return { machineId: item.id, machineName: item.name, online: false, sessions: [] }
      try {
        const result = await account.central.sessions(currentTeam, item.id)
        return {
          machineId: item.id,
          machineName: item.name,
          online: true,
          sessions: result
            .filter(entry => entry.session.archiveState !== "archived" && entry.session.archiveState !== "archiving"
              && entry.session.lifecycle !== "deleting" && entry.session.lifecycle !== "provision_failed")
            .sort((left, right) => (right.session.updatedAt ?? "").localeCompare(left.session.updatedAt ?? ""))
            .map(entry => ({ id: entry.session.id, title: entry.session.title || t("share.untitled"), updatedAt: entry.session.updatedAt })),
        }
      } catch (reason) {
        failures.push(reason)
        return { machineId: item.id, machineName: item.name, online: true, sessions: [] }
      }
    }))
    if (disposed || loadId !== sessionsLoadId) return
    sessionGroups.value = groups
    if (online.length > 0 && failures.length === online.length) sessionError.value = failures[0]
    else sessionsLoadedTeam = currentTeam
  } catch (reason) {
    if (!disposed && loadId === sessionsLoadId) sessionError.value = reason
  } finally {
    if (!disposed && loadId === sessionsLoadId) sessionsLoading.value = false
  }
}

function discardShare(): void {
  if (settled) return
  settled = true
  void incomingShare?.discard(props.share.id).catch(() => {})
}

function resetShare(): void {
  discardShare()
  dismiss()
}
const stopAccount = account.central.onEvent(event => {
  if (event.type === "accountChanged") resetShare()
})

function settle(): void {
  unsubscribeTransfers?.()
  if (settled) return
  if (screen.value === "sending" && jobIds.value.length > 0 && !allCompleted.value) {
    settled = true
    trackIncomingShareTransfers({
      filesApi,
      shareId: props.share.id,
      jobIds: [...jobIds.value],
      discard: async id => { await incomingShare?.discard(id) },
    })
  } else {
    discardShare()
  }
}

function applyTransfers(next: FileTransfer[]): void {
  transferSeq++
  transfers.value = next
  if (screen.value === "sending" && allCompleted.value) discardShare()
}

async function syncTransfersSnapshot(): Promise<void> {
  const seq = transferSeq
  const snapshot = await filesApi.transfers()
  if (!settled && seq === transferSeq) applyTransfers(snapshot)
}

async function sendMachine(): Promise<void> {
  const currentTarget = target.value
  if (settled || !currentTarget || !canSend.value) return
  pending.value = true
  enqueueFailed.value = false
  error.value = undefined
  machineNameForTransfer.value = machine.value?.name ?? ""
  screen.value = "sending"
  unsubscribeTransfers?.()
  // The queue retains even failed and cancelled jobs until its owner resets.
  unsubscribeTransfers = filesApi.onChanged(next => next.length ? applyTransfers(next) : resetShare())
  try {
    for (const file of props.share.files) {
      const id = await filesApi.enqueue({
        source: { target: { kind: "local" }, path: file.path },
        destination: { target: { ...currentTarget }, path: destinationPath.value },
        kind: "file",
      })
      if (settled) return
      jobIds.value = [...jobIds.value, id]
    }
    await syncTransfersSnapshot()
  } catch (reason) {
    enqueueFailed.value = true
    if (!settled) {
      error.value = reason
      try { await syncTransfersSnapshot() } catch { /* Best-effort snapshot after partial enqueue */ }
    }
  } finally {
    if (!disposed) pending.value = false
  }
}

async function runTransferAction(action: () => Promise<void>): Promise<void> {
  if (transferBusy.value) return
  transferBusy.value = true
  error.value = undefined
  try { await action() } catch (reason) { if (!disposed) error.value = reason }
  finally { if (!disposed) transferBusy.value = false }
}

async function sendSession(): Promise<void> {
  const selected = selectedSession.value
  if (settled || !selected || !canSend.value) return
  pending.value = true
  error.value = undefined
  try {
    if (account.teamId.value !== teamId.value) await account.selectTeam(teamId.value)
    if (settled) return
    if (account.teamId.value !== teamId.value || !account.machines.value.some(item => item.id === selected.machineId && item.teamId === teamId.value)) {
      throw new Error(account.notice.value || t("share.unavailable"))
    }
    const names = props.share.files.map(file => file.name)
    const joined = names.length > 3 ? `${names.slice(0, 3).join(", ")} +${names.length - 3}` : names.join(", ")
    const fallbackMessage = t(names.length === 1 ? "share.defaultMessageOne" : "share.defaultMessageMany", { names: joined, count: names.length })
    setPendingSessionShare({
      shareId: props.share.id,
      teamId: teamId.value,
      machineId: selected.machineId,
      sessionId: selected.id,
      files: props.share.files,
      message: message.value.trim() || fallbackMessage,
    }, id => incomingShare?.discard(id) ?? Promise.resolve())
    settled = true
    pushMachineRoute(activeRouter, account, selected.machineId, { name: "session", params: { sessionId: selected.id } })
    dismiss()
  } catch (reason) {
    if (!disposed) error.value = reason
  } finally {
    if (!disposed) pending.value = false
  }
}

function dismiss(): void {
  if (useDrawer.value) drawerOpen.value = false
  else dialog.value?.close()
}

function close(): void {
  if (!preventClose.value) dismiss()
}

function closed(): void {
  settle()
  if (!disposed) emit("close")
}

onBeforeUnmount(() => {
  stopAccount()
  settle()
  disposed = true
})
</script>

<template>
  <DefineBody>
    <div v-if="screen === 'landing'" class="flex flex-col gap-4" :class="useDrawer ? '' : 'mt-4'">
      <p class="m-0 text-[13px] text-ui-text-muted">{{ t("share.description") }}</p>
      <div class="flex min-w-0 items-center gap-3 rounded-xl border border-ui-border bg-ui-canvas px-3 py-2.5">
        <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-ui-accent/10 text-ui-accent">
          <Files :size="18" :stroke-width="1.75" aria-hidden="true" />
        </span>
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="truncate text-sm font-medium">{{ fileCountLabel }}</span>
          <span class="truncate text-xs text-ui-text-muted" :title="filePreview">{{ filePreview }} · {{ fileSize(totalSize) }}</span>
        </span>
      </div>
      <div class="grid gap-2.5">
        <button type="button" class="ui-option-card" data-share-feature="machine" @click="screen = 'machine'">
          <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-ui-accent/10 text-ui-accent">
            <HardDrive :size="18" :stroke-width="1.75" aria-hidden="true" />
          </span>
          <span class="flex min-w-0 flex-1 flex-col text-left">
            <span class="text-sm font-medium">{{ t("share.sendToMachine") }}</span>
            <span class="mt-0.5 text-xs leading-relaxed text-ui-text-muted">{{ t("share.sendToMachineDescription") }}</span>
          </span>
          <ChevronRight :size="16" :stroke-width="1.75" class="shrink-0 text-ui-text-faint" aria-hidden="true" />
        </button>
        <button type="button" class="ui-option-card" data-share-feature="session" @click="screen = 'session'">
          <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-ui-accent/10 text-ui-accent">
            <MessageSquare :size="18" :stroke-width="1.75" aria-hidden="true" />
          </span>
          <span class="flex min-w-0 flex-1 flex-col text-left">
            <span class="text-sm font-medium">{{ t("share.attachToSession") }}</span>
            <span class="mt-0.5 text-xs leading-relaxed text-ui-text-muted">{{ t("share.attachToSessionDescription") }}</span>
          </span>
          <ChevronRight :size="16" :stroke-width="1.75" class="shrink-0 text-ui-text-faint" aria-hidden="true" />
        </button>
      </div>
      <div v-if="!useDrawer" class="ui-dialog-actions">
        <UiButton type="button" @click="close">{{ t("catalog.cancel") }}</UiButton>
      </div>
    </div>

    <div v-else-if="screen === 'machine' || screen === 'session'" class="flex flex-col gap-3.5" :class="useDrawer ? '' : 'mt-4'">
      <p class="m-0 truncate rounded-xl border border-ui-border bg-ui-canvas px-3 py-2 text-xs text-ui-text-muted" :title="filePreview">
        <span class="font-medium text-ui-text">{{ fileCountLabel }}</span> · {{ filePreview }} · {{ fileSize(totalSize) }}
      </p>

      <div class="flex items-center justify-between gap-2">
        <span class="text-sm font-medium">{{ screen === "machine" ? t("share.machine") : t("share.sessions") }}</span>
        <UiDropdownMenu
          :label="t('share.changeTeam')"
          :disabled="account.teams.value.length <= 1 || pending"
          side="bottom"
          align="end"
          menu-class="min-w-48"
          trigger-class="cursor-pointer rounded-md bg-transparent px-1 py-0.5 text-xs font-medium text-ui-accent outline-none ui-motion hover:underline focus-visible:outline-2 focus-visible:outline-ui-accent disabled:cursor-default disabled:op-50 disabled:no-underline"
        >
          <template #trigger><span>{{ t("share.changeTeam") }}</span></template>
          <UiMenuLabel>{{ t("share.team") }}</UiMenuLabel>
          <UiMenuRadioGroup :model-value="teamId">
            <UiMenuRadioItem v-for="team in account.teams.value" :key="team.id" :value="team.id" :data-share-team-id="team.id" @select="teamId = team.id">{{ team.name }}</UiMenuRadioItem>
          </UiMenuRadioGroup>
        </UiDropdownMenu>
      </div>

      <template v-if="screen === 'machine'">
        <UiScrollArea v-if="machines.length" fade-size="sm" class="max-h-56 rounded-xl border border-ui-border bg-ui-canvas">
          <ul class="m-0 list-none p-0">
            <li v-for="item in machines" :key="item.id">
              <button
                type="button"
                class="flex min-h-11 w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left text-sm ui-motion hover:bg-ui-hover disabled:cursor-default disabled:op-50"
                :class="item.id === machineId && 'bg-ui-accent/10 text-ui-accent hover:bg-ui-accent/12'"
                :aria-pressed="item.id === machineId"
                :disabled="pending"
                :data-share-machine-id="item.id"
                @click="machineId = item.id"
              >
                <Monitor :size="15" :stroke-width="1.75" class="shrink-0 opacity-75" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">{{ item.name }}</span>
                <Unplug v-if="!item.online" :size="14" :stroke-width="1.75" class="shrink-0 text-ui-warning" :aria-label="t('machine.offline')" />
                <Check v-if="item.id === machineId" :size="15" :stroke-width="2" class="shrink-0" aria-hidden="true" />
              </button>
            </li>
          </ul>
        </UiScrollArea>

        <ErrorNotice v-if="machineError" :error="machineError" />
        <p v-if="machinesLoading" role="status" class="m-0 text-[13px] text-ui-text-muted">{{ t("share.loadingMachines") }}</p>
        <p v-else-if="!machines.length" class="m-0 text-[13px] text-ui-text-muted">{{ t("share.noMachines") }}</p>
        <p v-else-if="machine && !machine.online" class="m-0 rounded-xl border border-ui-warning/30 bg-ui-warning/8 px-3 py-2 text-[13px] text-ui-warning">{{ t("share.machineOffline") }}</p>

        <div v-if="!machine || machine.online" class="flex flex-col gap-1.5">
          <p class="m-0 text-[13px] text-ui-text-muted">{{ t("share.defaultFolderHint") }}</p>
          <p v-if="pathLoading" role="status" class="m-0 text-xs text-ui-text-faint">{{ t("share.loadingFolder") }}</p>
          <code v-else-if="destinationPath" class="block truncate rounded-lg border border-ui-border bg-ui-canvas px-2.5 py-1.5 text-xs text-ui-text-muted" :title="destinationPath" data-share-path>{{ destinationPath }}</code>
          <ErrorNotice v-if="pathError" :error="pathError" />
        </div>
      </template>

      <template v-else>
        <ShareSessionPicker v-model="selectedTarget" :groups="sessionGroups" :loading="sessionsLoading" :error="sessionError" :disabled="pending" @retry="loadSessionGroups" />
        <UiField v-model="message" :label="t('share.message')" :placeholder="t('share.messagePlaceholder')" :hint="t('share.messageHint')" :disabled="pending" maxlength="4000" />
      </template>

      <ErrorNotice v-if="error" :error="error" />
      <div v-if="!useDrawer" class="ui-dialog-actions">
        <UiButton type="button" :disabled="pending" @click="close">{{ t("catalog.cancel") }}</UiButton>
        <UiButton variant="primary" type="button" :loading="pending" :disabled="!canSend" data-share-send @click="screen === 'machine' ? sendMachine() : sendSession()">{{ t("share.send") }}</UiButton>
      </div>
    </div>

    <div v-else class="flex flex-col gap-4" :class="useDrawer ? '' : 'mt-4'" data-share-progress>
      <UiScrollArea v-if="activeTransfers.length" fade-size="sm" class="max-h-72 rounded-xl border border-ui-border bg-ui-canvas">
        <ul class="m-0 list-none p-0" :aria-label="t('files.queue')">
          <FileTransferRow
            v-for="task in activeTransfers"
            :key="task.id"
            :task="task"
            :busy="pending || transferBusy"
            :show-direction="false"
            @cancel="runTransferAction(() => filesApi.cancel($event.id))"
            @retry="(task, conflict?: FileConflict) => runTransferAction(() => filesApi.retry(task.id, conflict))"
          />
        </ul>
      </UiScrollArea>
      <p v-if="allCompleted" role="status" class="m-0 text-sm text-ui-text-muted">{{ t("share.sent") }}</p>
      <p v-else-if="transferActive && !useDrawer" class="m-0 text-xs text-ui-text-muted">{{ t("share.backgroundHint") }}</p>
      <ErrorNotice v-if="error" :error="error" />
      <div v-if="!preventClose" class="ui-dialog-actions">
        <UiButton variant="primary" type="button" class="w-full sm:w-auto" :disabled="pending || transferBusy" data-share-close @click="close">{{ t("common.close") }}</UiButton>
      </div>
    </div>
  </DefineBody>

  <BottomSheet v-if="useDrawer" :open="drawerOpen" :title="heading" fit-content :prevent-close="preventClose" @close="close" @after-close="closed">
    <template v-if="screen === 'machine' || screen === 'session'" #header-leading>
      <button
        type="button"
        class="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-ui-hover text-ui-text ui-motion hover:bg-ui-hover disabled:cursor-default disabled:op-40"
        :aria-label="t('share.back')"
        :title="t('share.back')"
        :disabled="pending"
        data-share-back
        @click="screen = 'landing'"
      >
        <ArrowLeft :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </template>
    <div class="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 pb-4" data-share-drawer-body>
      <ReuseBody />
    </div>
    <div v-if="screen === 'machine' || screen === 'session'" class="shrink-0 border-t border-ui-border bg-ui-canvas px-4 pt-3 pb-4">
      <UiButton variant="primary" type="button" class="min-h-11 w-full rounded-xl" :loading="pending" :disabled="!canSend" data-share-send-mobile @click="screen === 'machine' ? sendMachine() : sendSession()">
        {{ t("share.sendCount", { count: share.files.length }) }}
      </UiButton>
    </div>
  </BottomSheet>

  <UiDialog v-else ref="dialog" class="w-[34rem] max-w-[calc(100vw-2rem)]" :prevent-close="preventClose" @close="closed">
    <header class="flex min-h-8 items-center gap-2">
      <button
        v-if="screen === 'machine' || screen === 'session'"
        type="button"
        class="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-ui-text ui-motion hover:bg-ui-hover disabled:cursor-default disabled:op-40"
        :aria-label="t('share.back')"
        :title="t('share.back')"
        :disabled="pending"
        data-share-back
        @click="screen = 'landing'"
      >
        <ArrowLeft :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <DialogTitle class="ui-dialog-title min-w-0 flex-1 truncate">{{ heading }}</DialogTitle>
    </header>
    <ReuseBody />
  </UiDialog>
</template>
