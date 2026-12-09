<script setup lang="ts">
import { Activity, FolderSync, MonitorPlay, SquareTerminal } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { useRoute } from "vue-router"
import PaneHeader from "../components/chrome/PaneHeader.vue"
import WindowManager from "../components/chrome/WindowManager.vue"
import type { WindowActiveRequest, WindowItem } from "../components/chrome/window-manager-types.ts"
import UiScrollArea from "../components/common/UiScrollArea.vue"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { useFileTarget } from "../composables/useFileTarget.ts"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import { useUiShell } from "../core/container.ts"
import type {
  RemoteControlMachineContext,
  RemoteControlToolRegistration,
  RemoteControlToolText,
} from "../sdk/system/index.ts"
import { defineRecoverableAsyncComponent } from "../services/async-component.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { useTerminalsStore } from "../stores/terminals.ts"

const platformClient = usePlatformClient()
const uiShell = useUiShell()
const allowReload = () => platformClient.platform === "web"

const FileTransferPanel = defineRecoverableAsyncComponent(() => import("../components/files/FileTransferPanel.vue"), { allowReload })
const DesktopView = defineRecoverableAsyncComponent(() => import("./DesktopView.vue"), { allowReload })
const SystemStatusPanel = defineRecoverableAsyncComponent(() => import("../components/system/SystemStatusPanel.vue"), { allowReload })

const coreTools = [
  { id: "desktop", labelKey: "remoteControl.desktop", icon: MonitorPlay },
  { id: "files", labelKey: "files.title", icon: FolderSync },
  { id: "system", labelKey: "systemStatus.title", icon: Activity },
] as const

const props = defineProps<{ machineId: string }>()
const { t } = useI18n()
const route = useRoute()
const fleet = useFleetStore()
const terminals = useTerminalsStore()
const account = useAccountSession()

const machine = computed(() => fleet.findMachine(props.machineId))
const hasDesktop = computed(() => Boolean(
  machine.value?.desktop
  || account?.machines.value.find(item => item.id === props.machineId)?.capabilities?.desktop,
))
const currentTarget = computed(() => props.machineId === fleet.targetId)
const controlLabel = computed(() => machine.value?.local ? "machine.localControl" : "machine.remoteControl")
const files = platformClient.files
const target = useFileTarget(() => props.machineId)
const storageKey = computed(() => {
  const scope = target.value?.kind === "machine"
    ? `${target.value.teamId}:${target.value.machineId}`
    : props.machineId
  return `deskfleet.machine-window-layout-v1:${scope}`
})

const machineToolContext = computed<RemoteControlMachineContext | undefined>(() => {
  if (!machine.value) return undefined
  return {
    machineId: props.machineId,
    machineName: machine.value.name,
    local: Boolean(machine.value.local),
    online: machine.value.online,
    currentTarget: currentTarget.value,
    teamId: target.value?.kind === "machine" ? target.value.teamId : undefined,
    platform: platformClient.platform,
    mobile: Boolean(platformClient.mobile),
  }
})

function resolveToolText(text: RemoteControlToolText, context: RemoteControlMachineContext): string {
  return typeof text === "function" ? text(context) : text
}

const availableExtensionTools = computed<readonly RemoteControlToolRegistration[]>(() =>
  machineToolContext.value
    ? uiShell.state.remoteControlTools.value.filter(tool => tool.isAvailable(machineToolContext.value!))
    : [],
)
const extensionToolMap = computed(() => new Map(availableExtensionTools.value.map(tool => [tool.id, tool])))
const availableTools = computed(() => {
  const ctx = machineToolContext.value
  if (!ctx) return []
  const core = coreTools
    .filter(tool => tool.id !== "desktop" || !ctx.local)
    .map(tool => {
      const title = t(tool.labelKey)
      return { id: tool.id, title, tooltip: `${title} — ${ctx.machineName}`, icon: tool.icon }
    })
  const extensions = availableExtensionTools.value.map(tool => {
    const title = resolveToolText(tool.title, ctx)
    return {
      id: tool.id,
      slot: "extension" as const,
      unopenedKind: tool.id,
      title,
      tooltip: tool.tooltip ? resolveToolText(tool.tooltip, ctx) : title,
      icon: tool.icon,
    }
  })
  return [...core, ...extensions]
})

const windows = computed<WindowItem[]>(() => availableTools.value.map(tool => ({
  ...tool,
  lazy: true,
  renderer: "always",
})))

const machineTerminals = computed(() => currentTarget.value
  ? terminals.sessions.filter(terminal => terminal.worktreeId === undefined && terminal.kind !== "acp")
  : [])
const createTerminal = computed(() => currentTarget.value ? () => terminals.create() : undefined)

const desktopDisplay = computed(() => {
  const value = typeof route.query.display === "string" ? Number(route.query.display) : NaN
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
})

const defaultActiveId = computed<string | undefined>(() => {
  if (!machine.value) return undefined
  if (!machine.value.local && hasDesktop.value) return "desktop"
  const firstShell = machineTerminals.value[0]
  if (firstShell) return `terminal:${firstShell.id}`
  return "system"
})

const activeRequest = computed<WindowActiveRequest | undefined>(() => {
  if (!machine.value) return undefined
  const tab = typeof route.query.tab === "string" ? route.query.tab : ""
  const terminal = typeof route.query.terminal === "string" ? route.query.terminal : ""
  if (!tab && !terminal) return undefined

  const token = `${props.machineId}\0${tab}\0${terminal}`
  const requestedShell = terminal && machineTerminals.value.some(item => item.id === terminal) ? terminal : undefined
  if (tab === "terminal") {
    const shellId = requestedShell ?? machineTerminals.value[0]?.id
    return { token, panelId: shellId ? `terminal:${shellId}` : undefined }
  }
  if (tab && availableTools.value.some(tool => tool.id === tab)) {
    return { token, panelId: tab }
  }
  if (requestedShell) return { token, panelId: `terminal:${requestedShell}` }
  return undefined
})
</script>

<template>
  <WindowManager
    v-if="machine"
    as="div"
    :key="machineId"
    :scope-key="machineId"
    :storage-key="storageKey"
    :windows="windows"
    :default-active-id="defaultActiveId"
    :active-request="activeRequest"
    :terminals="machineTerminals"
    :create-terminal="createTerminal"
  >
    <template #prefix="{ compact }">
      <div
        data-machine-control-header
        :data-terminals-loaded="terminals.loaded ? 'true' : 'false'"
        :title="`${t(controlLabel)} — ${machine.name}`"
        :class="compact
          ? 'flex max-w-32 min-w-0 shrink-0 items-center gap-1 text-xs text-ui-text-muted'
          : 'flex max-w-44 min-w-0 items-center gap-1.5 px-1.5 text-[13px] font-medium text-ui-text'"
      >
        <component :is="machine.local ? SquareTerminal : MonitorPlay" :size="14" :stroke-width="1.75" :class="compact ? 'shrink-0' : 'shrink-0 text-ui-text-muted'" aria-hidden="true" />
        <span class="truncate">{{ machine.name }}</span>
        <span v-if="compact" aria-hidden="true" class="text-ui-text-faint">/</span>
        <span class="sr-only">{{ t(controlLabel) }}</span>
      </div>
    </template>
    <template #panel-desktop="{ active, activated }">
      <div v-if="activated && !machine.local" class="flex h-full min-h-0 flex-col p-3">
        <DesktopView
          :machine-id="machineId"
          :visible="active"
          :initial-display-id="desktopDisplay"
          :auto-connect="route.query.connect === '1'"
        />
      </div>
    </template>
    <template #panel-files="{ activated }">
      <UiScrollArea v-if="activated" orientation="both" class="h-full min-h-0" content-class="flex min-h-full flex-col p-3">
        <FileTransferPanel
          v-if="files && target && currentTarget"
          :key="target.kind === 'machine' ? `${target.teamId}:${target.machineId}` : 'local'"
          :api="files"
          :target="target"
          :machine-name="machine.name"
        />
        <p v-else class="m-auto p-6 text-sm text-ui-text-muted">{{ t('remoteControl.filesUnavailable') }}</p>
      </UiScrollArea>
    </template>
    <template #panel-system="{ active, activated }">
      <UiScrollArea v-if="activated" orientation="both" class="h-full min-h-0" content-class="flex min-h-full flex-col p-3">
        <SystemStatusPanel
          v-if="currentTarget"
          :machine-id="machineId"
          :machine-name="machine.name"
          :online="machine.online"
          :active="active"
        />
        <p v-else class="m-auto p-6 text-sm text-ui-text-muted">{{ t('systemStatus.unavailable') }}</p>
      </UiScrollArea>
    </template>
    <template #panel-extension="{ panelId, active, activated }">
      <UiScrollArea v-if="activated && !machine.local && machineToolContext && extensionToolMap.has(panelId)" orientation="both" class="h-full min-h-0" content-class="flex min-h-full flex-col p-3">
        <component :is="extensionToolMap.get(panelId)!.component" :context="machineToolContext" :active="active" />
      </UiScrollArea>
    </template>
  </WindowManager>

  <template v-else>
    <PaneHeader />
    <div class="flex min-h-0 flex-1 flex-col">
      <p class="m-auto p-6 text-sm text-ui-text-muted">{{ t('desktop.notFound') }}</p>
    </div>
  </template>
</template>
