<script setup lang="ts">
import { ChevronDown, LoaderCircle, LogIn } from "@lucide/vue"
import { useMediaQuery } from "@vueuse/core"
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable"
import type { AgentChoice, AgentConfiguration } from "@deskfleet/client/agent-configuration"
import type { AgentProviderInput } from "@deskfleet/protocol/provider"
import { supportsProviderUsage } from "@deskfleet/client/providers"
import { useAgentConfiguration } from "./useAgentConfiguration.ts"
import AgentProviderUsageMenu from "./AgentProviderUsageMenu.vue"
import GeminiPeriodicTableDialog from "./GeminiPeriodicTableDialog.vue"
import ProviderIcon from "../common/ProviderIcon.vue"
import BottomSheet from "../common/BottomSheet.vue"
import ConfirmDialog from "../common/ConfirmDialog.vue"
import UiDropdownMenu from "../common/UiDropdownMenu.vue"
import { UiMenuCheckboxItem, UiMenuItem, UiMenuLabel, UiMenuRadioGroup, UiMenuRadioItem, UiMenuSeparator, UiMenuSub } from "../common/ui-menu.ts"
import ProviderLoginDialog from "../settings/ProviderLoginDialog.vue"
import { findGemini4ElementById } from "../../services/gemini-periodic-table.ts"
import { useMachineClient } from "../../composables/usePlatformClient.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import { useAgentSessionsStore, type AgentSelection } from "../../stores/agent-sessions.ts"
import { useLayoutStore } from "../../stores/layout.ts"

const props = defineProps<{ workspaceId?: string; sessionId?: string; providerId?: string; selection?: AgentSelection; machineName?: string; disabled?: boolean }>()
const emit = defineEmits<{ loading: [value: boolean]; configuration: [value: AgentConfiguration | null]; "update:providerId": [value: string]; "update:selection": [value: AgentSelection] }>()
const { t, te } = useI18n()
const layout = useLayoutStore()
const coarsePointer = useMediaQuery("(pointer: coarse)")
const touch = computed(() => layout.compact || coarsePointer.value)
const providers = useProvidersStore()
const agents = useAgentSessionsStore()
const draftSelection = computed({
  get: () => props.selection ?? agents.draftConfiguration,
  set: (value: AgentSelection) => {
    if (props.selection === undefined) agents.draftConfiguration = value
    else emit("update:selection", value)
  },
})
const providerId = computed(() => props.sessionId ? agents.sessions[props.sessionId]?.provider ?? agents.configurations[props.sessionId]?.provider.id : props.providerId ?? providers.selectedId)
const selectedProvider = computed(() => providers.providers.find(provider => provider.id === providerId.value))
const showUsage = computed(() => !!providerId.value && supportsProviderUsage(selectedProvider.value?.template))
const session = computed(() => props.sessionId ? agents.sessions[props.sessionId] : undefined)
const sessionReady = computed(() => session.value?.lifecycle === undefined || session.value.lifecycle === "ready")
const pendingProvider = ref<string>()
watch(() => props.sessionId, () => { pendingProvider.value = undefined })
const pendingProviderName = computed(() => providers.providers.find(provider => provider.id === pendingProvider.value)?.name ?? pendingProvider.value)
const currentProviderName = computed(() => selectedProvider.value?.name ?? providerId.value ?? "")
const providerUnavailable = computed(() => !!(props.sessionId || props.providerId) && providers.loaded && !selectedProvider.value)
const periodicTableOpen = ref(false)
const { configuration, expanded, loading, changing, error, modelName, modelValue, requestedModel, reasoningEffort, modeName, ensureLoaded, toggle, changeModel, changeReasoningEffort, changeMode, changeConfigOption, reload, discover } = useAgentConfiguration(
  () => ({ workspaceId: props.workspaceId, sessionId: props.sessionId, providerId: providerId.value }),
  draftSelection,
  () => periodicTableOpen.value && isAntigravity.value,
)
const isAntigravity = computed(() => selectedProvider.value?.template === "antigravity" || (!selectedProvider.value && configuration.value?.provider.id === "antigravity"))
watch(isAntigravity, value => { if (!value) periodicTableOpen.value = false }, { flush: "sync" })
const currentModelId = computed(() => modelValue.value ?? (!props.sessionId && draftSelection.value.provider === providerId.value ? draftSelection.value.model : undefined))
const activeGeminiElement = computed(() => isAntigravity.value ? findGemini4ElementById(configuration.value?.models?.options ?? [], currentModelId.value) : null)
const providerPending = computed(() => !selectedProvider.value && !configuration.value && !providerUnavailable.value)
// Reading the menu or discovering completions cannot change delivery.
const switching = ref(false)
watch(() => switching.value || (loading.value && changing.value), value => emit("loading", value), { immediate: true, flush: "sync" })
watch(configuration, value => emit("configuration", value), { immediate: true })
defineExpose({ discover })
const root = useTemplateRef<InstanceType<typeof UiDropdownMenu>>("root")
const machineClient = useMachineClient()
const loginProvider = shallowRef<AgentProviderInput | null>(null)
const loginBusy = ref(false)
const loginError = ref<string | null>(null)
const loginCapability = ref<{ available: boolean; authenticated: boolean } | null>(null)
let loginStatusProviderId: string | undefined
let loginStatusRevision = 0
const canLoginProvider = computed(() => !!selectedProvider.value && selectedProvider.value.template !== "acp" && loginCapability.value?.available === true)
const loginActionLabel = computed(() => t(loginCapability.value?.authenticated ? "providers.setup.relogin" : "providers.setup.login"))

async function refreshLoginStatus(): Promise<void> {
  const revision = ++loginStatusRevision
  loginCapability.value = null
  const id = providerId.value
  if (!id || !selectedProvider.value || selectedProvider.value.template === "acp") return
  try {
    const snapshot = await machineClient.providers.list()
    if (revision !== loginStatusRevision) return
    const provider = snapshot.providers.find(item => item.id === id)
    if (!provider) return
    const { id: _providerId, ...input } = provider
    const result = await machineClient.providers.probe(input)
    if (revision !== loginStatusRevision) return
    loginCapability.value = {
      available: result.status === "found" && result.loginAvailable,
      authenticated: result.auth === "authenticated",
    }
  } catch {
    if (revision === loginStatusRevision) loginCapability.value = { available: false, authenticated: false }
  }
}

watch([expanded, providerId], ([open, id]) => {
  if (!open || id === loginStatusProviderId && loginCapability.value !== null) return
  loginStatusProviderId = id
  void refreshLoginStatus()
}, { immediate: true })

async function openLogin(): Promise<void> {
  const id = providerId.value
  if (!id || loginBusy.value) return
  loginBusy.value = true
  loginError.value = null
  try {
    const snapshot = await machineClient.providers.list()
    const provider = snapshot.providers.find(item => item.id === id)
    if (!provider) throw new Error(t("providers.unavailable"))
    const { id: _providerId, ...input } = provider
    loginProvider.value = input
    setOpen(false)
  } catch (reason) {
    loginError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    loginBusy.value = false
  }
}
function closeLogin(): void {
  loginProvider.value = null
  loginStatusProviderId = providerId.value
  void reload()
  void refreshLoginStatus()
}
type Control = "agent" | "model" | "reasoning" | "mode"
interface ConfigurationControl { id: Control; label: string; value?: string; name?: string; options: AgentChoice[]; disabled: boolean }
const active = ref<string | null>(null)
const extraOptions = computed(() => {
  const current = configuration.value
  const primary = new Set([current?.models?.id, current?.reasoningEfforts?.id, current?.modes?.id])
  return current?.configOptions?.filter(option => !primary.has(option.id)) ?? []
})

function optionGroups(control: ConfigurationControl) {
  const id = control.id === "model" ? configuration.value?.models?.id
    : control.id === "reasoning" ? configuration.value?.reasoningEfforts?.id
      : control.id === "mode" ? configuration.value?.modes?.id : undefined
  const raw = configuration.value?.configOptions?.find(option => option.id === id)
  if (raw?.type === "select" && raw.options.some(row => "group" in row)) {
    return raw.options.map(row => "group" in row ? {
      id: row.group, name: row.name, options: row.options.flatMap(value => control.options.filter(option => option.id === value.value)),
    } : { id: row.value, name: undefined, options: control.options.filter(option => option.id === row.value) })
  }
  return [{ id: control.id, name: undefined, options: control.options }]
}

function effortName(value: string, fallback?: string): string {
  return te(`composer.efforts.${value}`) ? t(`composer.efforts.${value}`) : fallback ?? value
}
const effortLabel = computed(() => reasoningEffort.value && effortName(reasoningEffort.value, configuration.value?.reasoningEfforts?.options.find(option => option.id === reasoningEffort.value)?.name))
const providerName = computed(() => selectedProvider.value?.name ?? configuration.value?.provider.name ?? t(providerUnavailable.value ? "providers.unavailable" : "composer.provider"))
const summary = computed(() => [providerName.value, modelName.value, effortLabel.value, modeName.value].filter(Boolean).join(" · "))
const controls = computed<ConfigurationControl[]>(() => [
  { id: "agent" as const, label: t("composer.provider"), value: providerId.value, name: providerName.value, options: providers.providers, disabled: props.disabled || !sessionReady.value || !providers.ready || !providers.providers.length },
  { id: "model" as const, label: t("composer.model"), value: modelValue.value, name: modelName.value, options: configuration.value?.models?.options ?? [], disabled: props.disabled || loading.value && !requestedModel.value || !configuration.value?.models?.options.length },
  { id: "reasoning" as const, label: t("composer.reasoningEffort"), value: configuration.value?.reasoningEfforts?.currentValue, name: effortLabel.value, options: configuration.value?.reasoningEfforts?.options.map(option => ({ ...option, name: effortName(option.id, option.name) })) ?? [], disabled: props.disabled || loading.value || !configuration.value?.reasoningEfforts?.options.length },
  { id: "mode" as const, label: t("composer.mode"), value: configuration.value?.modes?.currentValue, name: modeName.value, options: configuration.value?.modes?.options ?? [], disabled: props.disabled || loading.value || !configuration.value?.modes?.options.length },
])

function setOpen(open: boolean): void {
  if (open !== expanded.value) toggle()
  if (!open) active.value = null
}
async function closeOptions(control: Control): Promise<void> {
  active.value = null
  await nextTick()
  root.value?.contentElement?.querySelector<HTMLButtonElement>(`[data-agent-control="${control}"]`)?.focus()
}
function choose(control: Control, value: string): void {
  void closeOptions(control)
  if (control === "agent" && props.sessionId) {
    if (value !== providerId.value) pendingProvider.value = value
    return
  }
  if (control === "agent") {
    if (props.providerId === undefined) {
      if (props.selection === undefined) agents.markDraftOverride("provider")
      providers.selectedId = value
    } else emit("update:providerId", value)
  }
  if (control === "model") {
    if (!props.sessionId && props.selection === undefined) agents.markDraftOverride("model")
    void changeModel(value)
  }
  if (control === "reasoning") {
    if (!props.sessionId && props.selection === undefined) agents.markDraftOverride("reasoningEffort")
    void changeReasoningEffort(value)
  }
  if (control === "mode") {
    if (!props.sessionId && props.selection === undefined) agents.markDraftOverride("mode")
    void changeMode(value)
  }
}
async function confirmSwitch(): Promise<void> {
  const provider = pendingProvider.value
  if (!provider || !props.sessionId) return
  switching.value = true
  try { await agents.switchAgent(props.sessionId, provider) }
  finally { switching.value = false }
}
function openPeriodicTable(): void {
  if (!isAntigravity.value || props.disabled || !sessionReady.value) return
  if (expanded.value) setOpen(false)
  periodicTableOpen.value = true
  ensureLoaded()
}
function selectPeriodicModel(modelId: string): void {
  if (!props.sessionId && props.selection === undefined) agents.markDraftOverride("model")
  void changeModel(modelId)
}

const extraDisabled = computed(() => props.disabled || loading.value || !sessionReady.value)
const providerFor = (optionId: string) => providers.providers.find(item => item.id === optionId)
const extraSelectGroups = (option: Exclude<SessionConfigOption, { type: "boolean" }>) => option.options.map(row =>
  "group" in row ? { id: row.group, label: row.name, options: row.options } : { id: row.value, label: undefined, options: [row] })
function extraSelectSummary(option: Exclude<SessionConfigOption, { type: "boolean" }>): string {
  for (const group of extraSelectGroups(option)) {
    const match = group.options.find(choice => choice.value === option.currentValue)
    if (match) return match.name
  }
  return String(option.currentValue ?? "")
}
function toggleSubmenu(key: string, value: boolean): void { active.value = value ? key : active.value === key ? null : active.value }
function selectOnTouch(control: Control, event: Event): void {
  const select = event.currentTarget as HTMLSelectElement
  choose(control, select.value)
}
function selectExtraOnTouch(optionId: string, event: Event): void {
  const select = event.currentTarget as HTMLSelectElement
  active.value = null
  void changeConfigOption(optionId, select.value)
}
</script>

<template>
  <div data-agent-configuration class="flex min-w-0 items-center gap-1">
    <UiDropdownMenu ref="root" :open="!touch && expanded" :label="t('composer.configureAgent', { selection: summary })" :menu-label="t('composer.configuration')"
      :title="t('composer.provider')" trigger-class="ui-text-button min-w-0 max-w-full px-1.5 leading-5"
      :trigger-attrs="{ 'data-agent-configuration-trigger': '', 'data-composer-context': '' }"
      side="top" :side-offset="8" menu-class="w-72" :content-attrs="{ 'data-agent-configuration-menu': '', 'aria-busy': loading }" scrollable :portal-disabled="touch" @update:open="value => !touch && setOpen(value)"
    >
      <template #trigger-root="{ Trigger }">
        <component :is="touch ? 'button' : Trigger" type="button" data-agent-configuration-trigger data-composer-context v-bind="touch ? { 'aria-haspopup': 'dialog', 'aria-expanded': expanded, 'aria-label': t('composer.configureAgent', { selection: summary }), onPointerdown: (event: PointerEvent) => event.preventDefault(), onClick: () => setOpen(true) } : {}" :disabled="disabled" class="ui-text-button min-w-0 max-w-full px-1.5 leading-5">
          <span v-if="providerPending" class="h-4 w-4 shrink-0 rounded bg-ui-border" data-provider-pending aria-hidden="true" />
          <ProviderIcon v-else :icon="selectedProvider?.icon" :template="selectedProvider?.template" :size="16" />
          <span class="truncate">{{ modelName ?? providerName }}</span>
          <template v-if="effortLabel">{{ " " }}<span class="shrink-0 text-ui-text-faint">{{ effortLabel }}</span></template>
          <LoaderCircle v-if="requestedModel" :size="14" :stroke-width="1.75" class="shrink-0 animate-spin" aria-hidden="true" />
          <ChevronDown :size="14" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
        </component>
      </template>
      <template #trigger>
        <span v-if="providerPending" class="h-4 w-4 shrink-0 rounded bg-ui-border" data-provider-pending aria-hidden="true" />
        <ProviderIcon v-else :icon="selectedProvider?.icon" :template="selectedProvider?.template" :size="16" />
        <span class="truncate">{{ modelName ?? providerName }}</span>
        <template v-if="effortLabel">{{ " " }}<span class="shrink-0 text-ui-text-faint">{{ effortLabel }}</span></template>
        <LoaderCircle v-if="requestedModel" :size="14" :stroke-width="1.75" class="shrink-0 animate-spin" aria-hidden="true" />
        <ChevronDown :size="14" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
      </template>
      <!-- Place initial loading status at the top of the bottom-anchored menu so items below never shift down when loading finishes. -->
      <p v-if="loading" data-agent-configuration-loading class="-mx-1 m-0 mb-1 flex items-center gap-1.5 border-b border-ui-border px-3.5 py-2 text-xs text-ui-text-muted" role="status"><LoaderCircle :size="13" class="shrink-0 animate-spin" aria-hidden="true" />{{ t('composer.loadingConfiguration') }}</p>
      <UiMenuSub v-for="control in controls" :key="control.id" :label="control.label"
        :summary="control.name ?? (loading ? t('composer.loading') : t('composer.unavailable'))" :disabled="control.disabled"
        :open="active === control.id" :data-agent-control="control.id" :data-value="control.value"
        :content-attrs="{ 'data-agent-configuration-options': '' }" @update:open="toggleSubmenu(control.id, $event)"
      >
        <template v-if="control.id === 'model' && requestedModel" #trailing>
          <LoaderCircle :size="13" data-model-pending class="shrink-0 animate-spin text-ui-text-muted" aria-hidden="true" />
        </template>
        <UiMenuRadioGroup :model-value="control.value">
          <template v-for="group in optionGroups(control)" :key="group.id">
            <UiMenuLabel v-if="group.name" class="py-1.5 font-medium">{{ group.name }}</UiMenuLabel>
            <UiMenuRadioItem v-for="option in group.options" :key="option.id" :value="option.id" :description="option.description" :disabled="control.disabled" prevent-close :data-value="option.id" @select="choose(control.id, option.id)">
              <template v-if="control.id === 'agent'" #icon><ProviderIcon :icon="providerFor(option.id)?.icon" :template="providerFor(option.id)?.template" :size="15" /></template>
              {{ option.name }}
            </UiMenuRadioItem>
          </template>
        </UiMenuRadioGroup>
      </UiMenuSub>
      <template v-if="extraOptions.length">
        <UiMenuSeparator />
        <template v-for="option in extraOptions" :key="option.id">
          <UiMenuCheckboxItem v-if="option.type === 'boolean'" :checked="option.currentValue" :description="option.description ?? undefined" :disabled="extraDisabled" :data-agent-config-id="option.id" :data-config-category="option.category ?? undefined" @update:checked="changeConfigOption(option.id, $event)">{{ option.name }}</UiMenuCheckboxItem>
          <UiMenuSub v-else :label="option.name" :description="option.description ?? undefined" :summary="extraSelectSummary(option)" summary-class="max-w-28"
            :disabled="extraDisabled || !option.options.length" :open="active === `config:${option.id}`" :data-agent-config-id="option.id"
            :data-config-category="option.category ?? undefined" :data-value="String(option.currentValue ?? '')" @update:open="toggleSubmenu(`config:${option.id}`, $event)"
          >
            <UiMenuRadioGroup :model-value="String(option.currentValue ?? '')">
              <template v-for="group in extraSelectGroups(option)" :key="group.id">
                <UiMenuLabel v-if="group.label" class="py-1.5 font-medium">{{ group.label }}</UiMenuLabel>
                <UiMenuRadioItem v-for="choice in group.options" :key="choice.value" :value="choice.value" :description="choice.description ?? undefined" :disabled="extraDisabled" prevent-close :data-value="choice.value" @select="active = null; changeConfigOption(option.id, choice.value)">{{ choice.name }}</UiMenuRadioItem>
              </template>
            </UiMenuRadioGroup>
          </UiMenuSub>
        </template>
      </template>

      <template v-if="showUsage">
        <UiMenuSeparator />
        <AgentProviderUsageMenu :provider-id="providerId!" :open="active === 'usage'" :prefetch="expanded" @update:open="toggleSubmenu('usage', $event)" />
      </template>
      <template v-if="canLoginProvider && !error">
        <UiMenuSeparator />
        <UiMenuItem :icon="LogIn" prevent-close :disabled="loginBusy" data-agent-login @select="openLogin">{{ loginActionLabel }}</UiMenuItem>
      </template>
      <div v-if="error" class="-mx-1 mt-1 border-t border-ui-border px-1 pt-2 text-xs">
        <p role="alert" class="m-0 break-words px-2.5 text-ui-danger">{{ error }}</p>
        <UiMenuItem class="mt-2" prevent-close @select="reload">{{ t('composer.reloadConfiguration') }}</UiMenuItem>
        <UiMenuItem v-if="canLoginProvider" :icon="LogIn" class="mt-2" prevent-close :disabled="loginBusy" data-agent-login-error @select="openLogin">{{ loginActionLabel }}</UiMenuItem>
      </div>
      <p v-if="loginError" role="alert" class="mx-1 mt-1 border-t border-ui-border px-2.5 pt-2 text-xs break-words text-ui-danger">{{ loginError }}</p>
    </UiDropdownMenu>
    <BottomSheet v-if="touch" :open="expanded" :title="t('composer.configuration')" @close="setOpen(false)">
      <div data-agent-configuration-menu class="flex flex-col gap-3 px-4 pb-4" :aria-busy="loading">
        <p v-if="loading" data-agent-configuration-loading class="m-0 flex items-center gap-1.5 text-sm text-ui-text-muted" role="status"><LoaderCircle :size="13" class="shrink-0 animate-spin" aria-hidden="true" />{{ t('composer.loadingConfiguration') }}</p>
        <label v-for="control in controls" :key="control.id" class="relative flex min-h-11 items-center gap-3 border-b border-ui-border px-1 py-2 text-sm last:border-b-0">
          <span class="shrink-0">{{ control.label }}</span>
          <span aria-hidden="true" class="ml-auto min-w-0 truncate text-ui-text-muted">{{ control.name ?? (loading ? t('composer.loading') : t('composer.unavailable')) }}</span>
          <ChevronDown :size="15" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <select :aria-label="control.label" :data-agent-control="control.id" :data-value="control.value" :disabled="control.disabled" class="absolute inset-0 h-full w-full opacity-0" @change="selectOnTouch(control.id, $event)">
            <option v-if="!control.options.some(option => option.id === control.value)" :value="control.value ?? ''" selected disabled>{{ control.name ?? control.label }}</option>
            <option v-for="option in control.options" :key="option.id" :value="option.id" :selected="option.id === control.value">{{ option.name }}</option>
          </select>
        </label>
        <template v-for="option in extraOptions" :key="option.id">
          <label v-if="option.type === 'boolean'" class="flex min-h-11 items-center gap-3 border-b border-ui-border px-1 py-2 text-sm">
            <span>{{ option.name }}</span>
            <input type="checkbox" class="ml-auto" :checked="option.currentValue" :disabled="extraDisabled" :data-agent-config-id="option.id" @change="changeConfigOption(option.id, ($event.currentTarget as HTMLInputElement).checked)">
          </label>
          <label v-else class="relative flex min-h-11 items-center gap-3 border-b border-ui-border px-1 py-2 text-sm">
            <span class="shrink-0">{{ option.name }}</span>
            <span aria-hidden="true" class="ml-auto min-w-0 truncate text-ui-text-muted">{{ extraSelectSummary(option) }}</span>
            <ChevronDown :size="15" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
            <select :aria-label="option.name" :data-agent-config-id="option.id" :disabled="extraDisabled || !option.options.length" class="absolute inset-0 h-full w-full opacity-0" @change="selectExtraOnTouch(option.id, $event)">
              <template v-for="group in extraSelectGroups(option)" :key="group.id">
                <optgroup v-if="group.label" :label="group.label">
                  <option v-for="choice in group.options" :key="choice.value" :value="choice.value" :selected="choice.value === option.currentValue">{{ choice.name }}</option>
                </optgroup>
                <option v-else v-for="choice in group.options" :key="choice.value" :value="choice.value" :selected="choice.value === option.currentValue">{{ choice.name }}</option>
              </template>
            </select>
          </label>
        </template>
        <button v-if="canLoginProvider && !error" type="button" class="ui-text-button min-h-11 text-ui-accent" data-agent-login :disabled="loginBusy" @click="openLogin">{{ loginActionLabel }}</button>
        <div v-if="error" class="text-sm">
          <p role="alert" class="m-0 break-words text-ui-danger">{{ error }}</p>
          <button type="button" class="ui-text-button min-h-11 text-ui-accent" @click="reload">{{ t('composer.reloadConfiguration') }}</button>
        </div>
      </div>
    </BottomSheet>
    <button
      v-if="isAntigravity"
      type="button"
      data-gemini-periodic-table-trigger
      class="ui-text-button min-h-7 min-w-7 shrink-0 px-1.5 leading-5"
      :title="t('composer.geminiPeriodicTable.trigger')"
      :aria-label="t('composer.geminiPeriodicTable.trigger')"
      :disabled="disabled || !sessionReady"
      @click="openPeriodicTable"
    >
      <span
        v-if="activeGeminiElement"
        class="inline-flex min-h-[18px] min-w-[20px] items-center justify-center rounded border border-[rgb(var(--el-rgb)/0.45)] bg-[rgb(var(--el-rgb)/0.16)] px-1 py-0.5 font-mono text-[11px] font-semibold leading-none text-[color-mix(in_srgb,rgb(var(--el-rgb))_80%,var(--ui-color-text))] dark:border-[rgb(var(--el-rgb)/0.52)] dark:bg-[rgb(var(--el-rgb)/0.26)] dark:text-[color-mix(in_srgb,rgb(var(--el-rgb))_36%,#ffffff)]"
        :style="{ '--el-rgb': activeGeminiElement.rgb }"
        :data-gemini-element-chip="activeGeminiElement.symbol"
        aria-hidden="true"
      >{{ activeGeminiElement.symbol }}</span>
      <svg v-else viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true" class="shrink-0">
        <rect x="1.5" y="2.5" width="2.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.9" />
        <rect x="12" y="2.5" width="2.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.55" />
        <rect x="1.5" y="6.25" width="2.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.45" />
        <rect x="5" y="6.25" width="2.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.45" />
        <rect x="8.5" y="6.25" width="2.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.9" />
        <rect x="12" y="6.25" width="2.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.9" />
        <rect x="1.5" y="10" width="2.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.45" />
        <rect x="5" y="10" width="2.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.45" />
        <rect x="8.5" y="10" width="2.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.45" />
        <rect x="12" y="10" width="2.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.9" />
      </svg>
    </button>
    <GeminiPeriodicTableDialog
      v-if="periodicTableOpen && isAntigravity"
      :models="configuration?.models?.options ?? []"
      :current-model="currentModelId"
      :requested-model="requestedModel"
      :loading="loading"
      :error="error"
      :disabled="disabled || !sessionReady || (loading && !requestedModel)"
      @select="selectPeriodicModel"
      @reload="reload"
      @close="periodicTableOpen = false"
    />
    <ConfirmDialog
      v-if="pendingProvider"
      :title="t('composer.switchAgent.title')"
      :description="t('composer.switchAgent.description', { from: currentProviderName, to: pendingProviderName })"
      :confirm-label="t('composer.switchAgent.confirm')"
      tone="primary"
      :confirm="confirmSwitch"
      @close="pendingProvider = undefined"
    />
    <ProviderLoginDialog
      v-if="loginProvider"
      :provider="loginProvider"
      :machine-name="machineName ?? ''"
      :probe="machineClient.providers.probe"
      :install="machineClient.providers.install"
      :login="machineClient.providers.login"
      @close="closeLogin"
    />
  </div>
</template>
