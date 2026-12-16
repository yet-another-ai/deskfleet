<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import UiSwitch from "../common/UiSwitch.vue"
import { Import, LoaderCircle, Pencil, Plug, Plus, Trash2 } from "@lucide/vue"
import { useLocalStorage } from "@vueuse/core"
import { computed, onBeforeUnmount, ref, toRaw, watch } from "vue"
import { useI18n } from "vue-i18n"
import { mcpServersClient, type McpServerConfig, type McpServerInput, type McpServerStatus, type McpServerTool } from "@deskfleet/client/mcp-servers"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useOptionalMachineClient } from "../../composables/usePlatformClient.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import MachineTabs from "../account/MachineTabs.vue"
import ConfirmDialog from "../common/ConfirmDialog.vue"
import McpServerDialog from "./McpServerDialog.vue"
import ProviderMcpImportDialog from "./ProviderMcpImportDialog.vue"
import { formatMcpTransport } from "./mcp-transport.ts"

type ServerStatusState = "loading" | "connected" | "disconnected"
interface ServerStatusView { state: ServerStatusState; tools: McpServerTool[]; error?: string }

const { t } = useI18n()
const developerMode = useLocalStorage("deskfleet.developer-mode", false)
const account = useAccountSession()
const fleet = useOptionalMachineClient() ? useFleetStore() : undefined
const api = account && fleet && mcpServersClient(account.central, account.teamId.value!, fleet.targetId)
const online = computed(() => !!api && (account?.machine.value?.online ?? fleet?.localDesktopTarget.online))
const servers = ref<McpServerConfig[]>([])
const statuses = ref<Record<string, ServerStatusView>>({})
const loaded = ref(false)
const loading = ref(false)
const pending = ref(false)
const error = ref<string>()
const editor = ref<{ initial?: McpServerConfig }>()
const removing = ref<McpServerConfig>()
const importing = ref(false)
const importPending = ref(false)
const busy = computed(() => pending.value || importPending.value)
let revision = 0
let statusEpoch = 0
let disposed = false
const statusSequences = new Map<string, number>()
function statusFor(server: McpServerConfig): ServerStatusView {
  if (!online.value || !server.enabled) return { state: "disconnected", tools: [] }
  return statuses.value[server.id] ?? { state: "loading", tools: [] }
}
async function refreshServerStatus(server: McpServerConfig): Promise<void> {
  const client = api
  if (!client) return
  const epoch = statusEpoch
  const sequence = (statusSequences.get(server.id) ?? 0) + 1
  statusSequences.set(server.id, sequence)
  const current = () => !disposed && epoch === statusEpoch && statusSequences.get(server.id) === sequence
  if (!server.enabled) {
    statuses.value[server.id] = { state: "disconnected", tools: [] }
    return
  }
  statuses.value[server.id] = { state: "loading", tools: [] }
  try {
    const result: McpServerStatus = await client.status(server.id)
    if (!current()) return
    statuses.value[server.id] = {
      state: result.status,
      tools: result.tools,
      ...(result.error ? { error: result.error } : {}),
    }
  } catch (reason) {
    if (!current()) return
    statuses.value[server.id] = { state: "disconnected", tools: [], error: reason instanceof Error ? reason.message : String(reason) }
  }
}
function forgetServerStatus(id: string): void {
  statusSequences.set(id, (statusSequences.get(id) ?? 0) + 1)
  const next = { ...statuses.value }
  delete next[id]
  statuses.value = next
}
function statusTone(server: McpServerConfig): string {
  const state = statusFor(server).state
  return state === "connected" ? "text-ui-success" : state === "loading" ? "text-ui-text-muted" : "text-ui-text-faint"
}
async function refresh(): Promise<void> {
  const request = ++revision
  ++statusEpoch
  statusSequences.clear()
  if (!online.value || !api) { loading.value = false; statuses.value = {}; return }
  loading.value = true
  try {
    const snapshot = await api.list()
    if (disposed || request !== revision) return
    servers.value = snapshot.servers
    loaded.value = true
    error.value = undefined
    statuses.value = {}
    for (const server of snapshot.servers) void refreshServerStatus(server)
  } catch (reason) { if (!disposed && request === revision) error.value = reason instanceof Error ? reason.message : String(reason) }
  finally { if (!disposed && request === revision) loading.value = false }
}
async function mutate<T>(work: () => Promise<T>): Promise<T> {
  if (!online.value || !api) throw new Error(t("mcpServers.offline"))
  if (pending.value) throw new Error(t("mcpServers.busy"))
  ++revision
  loading.value = false
  pending.value = true
  error.value = undefined
  try { return await work() }
  finally { if (!disposed) pending.value = false }
}
function replace(server: McpServerConfig): void {
  const index = servers.value.findIndex(value => value.id === server.id)
  if (index < 0) servers.value.push(server)
  else servers.value[index] = server
}
async function save(input: McpServerInput): Promise<void> {
  const initial = editor.value?.initial
  await mutate(async () => {
    const server = initial ? await api!.update(initial.id, input) : await api!.create(input)
    if (!disposed) { replace(server); void refreshServerStatus(server) }
  })
}
async function toggle(server: McpServerConfig): Promise<void> {
  const raw = toRaw(server)
  const input: McpServerInput = raw.transport === "stdio"
    ? { name: raw.name, enabled: !raw.enabled, transport: "stdio", command: raw.command, args: raw.args, env: raw.env }
    : { name: raw.name, enabled: !raw.enabled, transport: "http", url: raw.url, headers: raw.headers, ...(raw.protocol ? { protocol: raw.protocol } : {}) }
  try { await mutate(async () => {
    const updated = await api!.update(raw.id, input)
    if (!disposed) { replace(updated); void refreshServerStatus(updated) }
  }) } catch (reason) { if (!disposed) error.value = reason instanceof Error ? reason.message : String(reason) }
}
async function remove(): Promise<void> {
  const server = removing.value
  if (!server) return
  await mutate(async () => {
    await api!.remove(server.id)
    if (!disposed) {
      servers.value = servers.value.filter(value => value.id !== server.id)
      forgetServerStatus(server.id)
    }
  })
}
watch(online, () => { void refresh() }, { immediate: true })
watch([() => account?.teamId.value, () => account?.machineId.value], () => { importing.value = false })
const focus = () => { if (!busy.value && !editor.value && !removing.value && !importing.value) void refresh() }
window.addEventListener("focus", focus)
onBeforeUnmount(() => { disposed = true; revision++; window.removeEventListener("focus", focus) })
</script>

<template>
  <div class="mb-6 flex flex-wrap items-center justify-between gap-4">
    <h1 class="ui-page-title">{{ t('mcpServers.title') }}</h1>
    <div class="flex flex-wrap gap-2">
      <UiButton type="button" data-mcp-import :disabled="!online || !loaded || busy" @click="importing = true"><Import :size="16" aria-hidden="true" />{{ t('mcpServers.import.fromAgent') }}</UiButton>
      <UiButton type="button" data-mcp-add :disabled="!online || !loaded || busy" @click="editor = {}"><Plus :size="16" aria-hidden="true" />{{ t('mcpServers.add') }}</UiButton>
    </div>
  </div>
  <MachineTabs :label="t('mcpServers.machines')" :disabled="busy" class="mb-5" />
  <p v-if="!online" role="status" class="m-0 mb-4 text-sm text-ui-text-muted">{{ t(account ? 'mcpServers.offline' : 'schedules.signIn') }}</p>
  <div v-if="error" class="mb-4 flex items-center justify-between gap-3"><p role="alert" class="m-0 text-sm text-ui-danger">{{ error }}</p><UiButton type="button" :disabled="!online || loading || busy" @click="refresh">{{ t('folderPicker.retry') }}</UiButton></div>
  <p v-if="loading && !loaded" role="status" class="m-0 py-5 text-sm text-ui-text-muted">{{ t('mcpServers.loading') }}</p>
  <template v-if="loaded">
    <div class="ui-section-header"><h2 class="ui-section-title">{{ t('mcpServers.servers') }}</h2><UiButton variant="ghost" size="sm" type="button" class="cursor-pointer hover:bg-ui-hover disabled:op-50" :disabled="!online || loading || busy" @click="refresh">{{ t('catalog.refresh') }}</UiButton></div>
    <div v-if="!servers.length" class="ui-empty"><Plug :size="25" class="mb-2 text-ui-text-muted" aria-hidden="true" /><p class="m-0 text-sm text-ui-text-muted">{{ t('mcpServers.empty') }}</p></div>
    <ul v-else class="ui-card">
      <li v-for="server in servers" :key="server.id" :data-mcp-server="server.id" class="px-4 py-3">
        <div class="flex flex-wrap items-center gap-3">
          <Plug :size="18" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="truncate text-sm font-medium">{{ server.name }}</span>
              <span v-if="server.builtIn" class="ui-badge shrink-0">{{ t('mcpServers.builtIn') }}</span>
              <span class="inline-flex shrink-0 items-center gap-1.5 text-xs" :class="statusTone(server)" :data-mcp-status="statusFor(server).state">
                <LoaderCircle v-if="statusFor(server).state === 'loading'" :size="12" class="animate-spin" aria-hidden="true" />
                <span v-else class="ui-status-dot size-2" :class="statusFor(server).state === 'connected' ? 'text-ui-success' : 'text-ui-text-faint'" aria-hidden="true" />
                {{ t(`mcpServers.status.${statusFor(server).state}`) }}
              </span>
            </div>
            <span class="text-xs text-ui-text-muted">{{ formatMcpTransport(server, t) }}</span>
          </div>
          <UiSwitch
            data-mcp-toggle
            :model-value="server.enabled"
            :aria-label="t(server.enabled ? 'mcpServers.disableNamed' : 'mcpServers.enableNamed', { name: server.name })"
            :disabled="!online || busy"
            @update:model-value="toggle(server)"
          />
          <UiButton v-if="!server.builtIn || developerMode" type="button" data-mcp-edit class="px-2" :aria-label="t('mcpServers.editNamed', { name: server.name })" :disabled="!online || busy" @click="editor = { initial: server }"><Pencil :size="14" aria-hidden="true" /></UiButton>
          <UiButton v-if="!server.builtIn" type="button" data-mcp-remove class="px-2" :aria-label="t('mcpServers.removeNamed', { name: server.name })" :disabled="!online || busy" @click="removing = server"><Trash2 :size="14" aria-hidden="true" /></UiButton>
        </div>
        <div v-if="statusFor(server).error || statusFor(server).state === 'connected'" class="mt-2 pl-[1.875rem]" data-mcp-server-details>
          <p v-if="statusFor(server).error" class="m-0 break-words text-xs leading-5 text-ui-danger">{{ statusFor(server).error }}</p>
          <template v-if="statusFor(server).state === 'connected'">
            <p class="m-0 text-xs font-medium text-ui-text-muted">{{ t('mcpServers.availableTools') }} ({{ statusFor(server).tools.length }})</p>
            <ul v-if="statusFor(server).tools.length" class="m-0 mt-1.5 flex list-none flex-col gap-1.5 p-0">
              <li v-for="tool in statusFor(server).tools" :key="tool.name" :data-mcp-tool="tool.name" class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span class="text-xs font-medium">{{ tool.title ?? tool.name }}</span>
                <span v-if="tool.title && tool.title !== tool.name" class="font-mono text-[11px] text-ui-text-muted">{{ tool.name }}</span>
                <span v-if="tool.description" class="line-clamp-2 min-w-0 basis-full break-words text-xs leading-5 text-ui-text-muted sm:flex-1 sm:basis-auto" :title="tool.description">{{ tool.description }}</span>
              </li>
            </ul>
            <p v-else class="m-0 mt-1 text-xs text-ui-text-muted">{{ t('mcpServers.noTools') }}</p>
          </template>
        </div>
      </li>
    </ul>
    <p class="m-0 mt-4 text-xs leading-5 text-ui-text-muted">{{ t('mcpServers.appliesNext') }}</p>
  </template>
  <ProviderMcpImportDialog v-if="importing && fleet" :machine-name="account?.machine.value?.name ?? fleet.localDesktopTarget.name" @busy="importPending = $event" @imported="refresh" @close="importing = false" />
  <McpServerDialog v-if="editor" :initial="editor.initial" :disabled="!online" :save="save" @close="editor = undefined" />
  <ConfirmDialog v-if="removing" :title="t('mcpServers.removeTitle', { name: removing.name })" :description="t('mcpServers.removeHint')" :confirm-label="t('mcpServers.remove')" :confirm="remove" @close="removing = undefined" />
</template>
