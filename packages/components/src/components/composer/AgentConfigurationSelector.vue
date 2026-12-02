<script setup lang="ts">
import SpringSurface from "../common/SpringSurface.ts"
import { Check, ChevronDown, ChevronRight, LoaderCircle } from "@lucide/vue"
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuPortal, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuRoot, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "reka-ui"
import { computed, nextTick, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentChoice, AgentConfiguration } from "@deskfleet/client/agent-configuration"
import { supportsProviderUsage } from "@deskfleet/client/providers"
import { useAgentConfiguration } from "./useAgentConfiguration.ts"
import AgentConfigOptionMenu from "./AgentConfigOptionMenu.vue"
import AgentProviderUsageMenu from "./AgentProviderUsageMenu.vue"
import GeminiPeriodicTableDialog from "./GeminiPeriodicTableDialog.vue"
import ProviderIcon from "../common/ProviderIcon.vue"
import ConfirmDialog from "../common/ConfirmDialog.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import { findGemini4ElementById } from "../../services/gemini-periodic-table.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import { useAgentSessionsStore, type AgentSelection } from "../../stores/agent-sessions.ts"

const props = defineProps<{ workspaceId?: string; sessionId?: string; providerId?: string; selection?: AgentSelection; disabled?: boolean }>()
const emit = defineEmits<{ loading: [value: boolean]; configuration: [value: AgentConfiguration | null]; "update:providerId": [value: string]; "update:selection": [value: AgentSelection] }>()
const { t, te } = useI18n()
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
const pendingProviderName = computed(() => providers.providers.find(provider => provider.id === pendingProvider.value)?.name ?? pendingProvider.value)
const currentProviderName = computed(() => selectedProvider.value?.name ?? providerId.value ?? "")
const providerUnavailable = computed(() => !!(props.sessionId || props.providerId) && providers.loaded && !selectedProvider.value)
const periodicTableOpen = ref(false)
const { configuration, expanded, loading, error, modelName, modelValue, requestedModel, reasoningEffort, modeName, ensureLoaded, toggle, changeModel, changeReasoningEffort, changeMode, changeConfigOption, reload, discover } = useAgentConfiguration(
  () => ({ workspaceId: props.workspaceId, sessionId: props.sessionId, providerId: providerId.value }),
  draftSelection,
  () => periodicTableOpen.value && isAntigravity.value,
)
const isAntigravity = computed(() => selectedProvider.value?.template === "antigravity" || (!selectedProvider.value && configuration.value?.provider.id === "antigravity"))
watch(isAntigravity, value => { if (!value) periodicTableOpen.value = false }, { flush: "sync" })
const currentModelId = computed(() => modelValue.value ?? (!props.sessionId && draftSelection.value.provider === providerId.value ? draftSelection.value.model : undefined))
const activeGeminiElement = computed(() => isAntigravity.value ? findGemini4ElementById(configuration.value?.models?.options ?? [], currentModelId.value) : null)
const providerPending = computed(() => !selectedProvider.value && !configuration.value && !providerUnavailable.value)
watch(loading, value => emit("loading", value), { immediate: true })
watch(configuration, value => emit("configuration", value), { immediate: true })
defineExpose({ discover })
const root = useTemplateRef<{ $el: HTMLElement }>("root")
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
  root.value?.$el.querySelector<HTMLButtonElement>(`[data-agent-control="${control}"]`)?.focus()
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
  await agents.switchAgent(props.sessionId, provider)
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
</script>

<template>
  <div data-agent-configuration class="flex min-w-0 items-center gap-1">
    <DropdownMenuRoot :open="expanded" :modal="false" @update:open="setOpen">
      <DropdownMenuTrigger data-agent-configuration-trigger data-composer-context class="ui-text-button min-w-0 max-w-full px-1.5 leading-5" :title="t('composer.provider')" :aria-label="t('composer.configureAgent', { selection: summary })">
        <span v-if="providerPending" class="h-4 w-4 shrink-0 rounded bg-ui-border" data-provider-pending aria-hidden="true" />
        <ProviderIcon v-else :icon="selectedProvider?.icon" :template="selectedProvider?.template" :size="16" />
        <span class="truncate">{{ modelName ?? providerName }}</span>
        <template v-if="effortLabel">{{ " " }}<span class="shrink-0 text-ui-text-faint">{{ effortLabel }}</span></template>
        <LoaderCircle v-if="requestedModel" :size="14" :stroke-width="1.75" class="shrink-0 animate-spin" aria-hidden="true" />
        <ChevronDown :size="14" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuContent :as="SpringSurface" ref="root" data-agent-configuration-menu :aria-label="t('composer.configuration')" :aria-busy="loading" class="ui-menu z-50 flex max-h-[var(--reka-popper-available-height)] w-72 flex-col overflow-hidden p-0" side="top" align="start" :side-offset="8" :collision-padding="8" loop>
          <UiScrollArea :focusable="false" fade-size="sm" class="min-h-0 flex-auto" content-class="p-1">
            <!-- Place initial loading status at the top of the bottom-anchored menu so items below never shift down when loading finishes. -->
            <p v-if="loading" data-agent-configuration-loading class="-mx-1 m-0 mb-1 flex items-center gap-1.5 border-b border-ui-border px-3.5 py-2 text-xs text-ui-text-muted" role="status"><LoaderCircle :size="13" class="shrink-0 animate-spin" aria-hidden="true" />{{ t('composer.loadingConfiguration') }}</p>
            <DropdownMenuSub v-for="control in controls" :key="control.id" :open="active === control.id" @update:open="active = $event ? control.id : active === control.id ? null : active">
              <DropdownMenuSubTrigger as="button" type="button" :data-agent-control="control.id" :data-value="control.value" :disabled="control.disabled" class="ui-menu-item gap-3 focus:outline-none" :class="active === control.id && 'bg-ui-hover'">
                <span>{{ control.label }}</span>
                <span class="ml-auto truncate text-ui-text-muted">{{ control.name ?? (loading ? t('composer.loading') : t('composer.unavailable')) }}</span>
                <LoaderCircle v-if="control.id === 'model' && requestedModel" :size="13" class="shrink-0 animate-spin text-ui-text-muted" data-model-pending aria-hidden="true" />
                <ChevronRight :size="14" class="shrink-0 text-ui-text-faint" aria-hidden="true" />
              </DropdownMenuSubTrigger>
              <DropdownMenuPortal>
                <DropdownMenuSubContent :as="SpringSurface" data-agent-configuration-options :aria-label="control.label" :side-offset="4" :collision-padding="8" class="ui-menu z-50 flex max-h-[min(20rem,var(--reka-popper-available-height))] min-w-48 max-w-[min(20rem,calc(100vw-16px))] flex-col overflow-hidden p-0" loop>
                  <UiScrollArea :focusable="false" fade-size="sm" class="min-h-0 flex-auto" content-class="p-1">
                    <DropdownMenuRadioGroup :model-value="control.value">
                      <template v-for="group in optionGroups(control)" :key="group.id">
                        <DropdownMenuLabel v-if="group.name" class="px-2.5 py-1.5 text-xs font-medium text-ui-text-muted">{{ group.name }}</DropdownMenuLabel>
                        <DropdownMenuRadioItem v-for="option in group.options" :key="option.id" as="button" type="button" :value="option.id" :data-value="option.id" :disabled="control.disabled" class="ui-menu-item focus:outline-none" @select.prevent="choose(control.id, option.id)">
                          <ProviderIcon v-if="control.id === 'agent'" :icon="providers.providers.find(provider => provider.id === option.id)?.icon" :template="providers.providers.find(provider => provider.id === option.id)?.template" :size="15" class="text-ui-text-muted" />
                          <span class="min-w-0 flex-1 text-left">
                            <span class="block" :class="option.description ? 'whitespace-normal' : 'truncate'">{{ option.name }}</span>
                            <span v-if="option.description" class="mt-0.5 block whitespace-normal text-xs text-ui-text-muted">{{ option.description }}</span>
                          </span>
                          <Check v-if="control.value === option.id" :size="15" class="shrink-0" aria-hidden="true" />
                        </DropdownMenuRadioItem>
                      </template>
                    </DropdownMenuRadioGroup>
                  </UiScrollArea>
                </DropdownMenuSubContent>
              </DropdownMenuPortal>
            </DropdownMenuSub>
            <DropdownMenuSeparator v-if="extraOptions.length" class="-mx-1 my-1 h-px bg-ui-border" />
            <AgentConfigOptionMenu v-for="option in extraOptions" :key="option.id" :option="option" :open="active === `config:${option.id}`" :disabled="disabled || loading || !sessionReady" @update:open="active = $event ? `config:${option.id}` : active === `config:${option.id}` ? null : active" @change="changeConfigOption(option.id, $event)" />
            <template v-if="showUsage">
              <DropdownMenuSeparator class="-mx-1 my-1 h-px bg-ui-border" />
              <AgentProviderUsageMenu :provider-id="providerId!" :open="active === 'usage'" :prefetch="expanded" @update:open="active = $event ? 'usage' : active === 'usage' ? null : active" />
            </template>
            <div v-if="error" class="-mx-1 mt-1 border-t border-ui-border px-1 pt-2 text-xs">
              <p role="alert" class="m-0 break-words px-2.5 text-ui-danger">{{ error }}</p>
              <DropdownMenuItem as="button" type="button" class="ui-menu-item mt-2" @select.prevent="reload">{{ t('composer.reloadConfiguration') }}</DropdownMenuItem>
            </div>
          </UiScrollArea>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenuRoot>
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
        class="gemini-element-chip inline-flex min-h-[18px] min-w-[20px] items-center justify-center rounded px-1 py-0.5 font-mono text-[11px] font-semibold leading-none"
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
  </div>
</template>

<style scoped>
.gemini-element-chip {
  border: 1px solid rgb(var(--el-rgb) / 0.45);
  background: rgb(var(--el-rgb) / 0.16);
  color: color-mix(in srgb, rgb(var(--el-rgb)) 80%, var(--ui-color-text));
}

:global(:is(:root.dark:not([data-theme="light"]), [data-theme="dark"])) .gemini-element-chip {
  border-color: rgb(var(--el-rgb) / 0.52);
  background: rgb(var(--el-rgb) / 0.26);
  color: color-mix(in srgb, rgb(var(--el-rgb)) 36%, #ffffff);
}
</style>
