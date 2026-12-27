<script setup lang="ts">
import { LoaderCircle, TriangleAlert } from "@lucide/vue"
import { watchImmediate } from "@vueuse/core"
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentConfiguration } from "@deskfleet/client/agent-configuration"
import type { AgentProviderConfig } from "@deskfleet/protocol/provider"
import type {
  SessionDefaults,
  SessionDefaultsSnapshot,
  SessionDefaultsUpdate,
  SessionModelDefault,
  SessionPermissionModeDefault,
  SessionToolApprovalDefault,
} from "@deskfleet/protocol/session-defaults"
import type { SuperCoordinatorOptions } from "@deskfleet/protocol/super-agent"
import { useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import ConfirmDialog from "../common/ConfirmDialog.vue"
import UiButton from "../common/UiButton.vue"
import UiSelect from "../common/UiSelect.vue"
import SettingsRow from "./SettingsRow.vue"

const DEFAULT_VALUE = "__default__"

const props = defineProps<{
  providers: AgentProviderConfig[]
  machineId?: string
  disabled?: boolean
  hideHeader?: boolean
  headingId?: string
}>()

const { t, te } = useI18n()
const agents = useAgentSessionsStore()
const workspaceAgentMode = useWorkspaceAgentMode()
const showCoordinator = computed(() => workspaceAgentMode.value)
const resolvedHeadingId = computed(() => props.headingId ?? "new-session-defaults-heading")

const saved = shallowRef<SessionDefaultsSnapshot | null>(null)
const loading = ref(false)
const saving = ref(false)
const loadError = ref("")
const saveError = ref("")
const saveStatus = ref("")
const confirmingAutoApprove = ref(false)

// Draft form fields (independent across the 4 categories).
const coordinatorProvider = ref(DEFAULT_VALUE)
const coordinatorModel = ref(DEFAULT_VALUE)
const coordinatorEffort = ref(DEFAULT_VALUE)

const executorProvider = ref(DEFAULT_VALUE)
const executorModel = ref(DEFAULT_VALUE)
const executorEffort = ref(DEFAULT_VALUE)

const permissionModeProvider = ref(DEFAULT_VALUE)
const permissionMode = ref(DEFAULT_VALUE)

const toolApproval = ref<SessionToolApprovalDefault>("manual")

// Live capability catalogs discovered from the target machine.
const coordinatorCatalog = shallowRef<SuperCoordinatorOptions | null>(null)
const coordinatorCatalogLoading = ref(false)
const coordinatorCatalogError = ref("")

const executorCatalog = shallowRef<AgentConfiguration | null>(null)
const executorCatalogLoading = ref(false)
const executorCatalogError = ref("")

const modeCatalog = shallowRef<AgentConfiguration | null>(null)
const modeCatalogLoading = ref(false)
const modeCatalogError = ref("")

let disposed = false
let loadRevision = 0
let coordinatorProbeRev = 0
let executorProbeRev = 0
let modeProbeRev = 0
onScopeDispose(() => { disposed = true; loadRevision++; coordinatorProbeRev++; executorProbeRev++; modeProbeRev++ })

const providerIds = computed(() => new Set(props.providers.map(provider => provider.id)))
const effortLabel = (id: string, fallback = id) => te(`composer.efforts.${id}`) ? t(`composer.efforts.${id}`) : fallback

const providerOptions = computed(() => [
  { value: DEFAULT_VALUE, label: t("sessionDefaults.unconfigured") },
  ...props.providers.map(provider => ({ value: provider.id, label: provider.name })),
])

const coordinatorModelOptions = computed(() => {
  const models = coordinatorCatalog.value?.models ?? []
  return [
    { value: DEFAULT_VALUE, label: t("superAgent.providerDefault") },
    ...models.map(item => ({ value: item.id, label: item.name })),
  ]
})

const coordinatorEffortOptions = computed(() => {
  const catalog = coordinatorCatalog.value
  const model = coordinatorModel.value === DEFAULT_VALUE ? undefined : coordinatorModel.value
  const efforts = model
    ? (catalog?.models.find(item => item.id === model)?.reasoningEfforts ?? [])
    : (catalog?.defaultReasoningEfforts ?? [])
  return [
    { value: DEFAULT_VALUE, label: t("superAgent.providerDefault") },
    ...efforts.map(id => ({ value: id, label: effortLabel(id) })),
  ]
})

const executorModelOptions = computed(() => {
  const options = executorCatalog.value?.models?.options ?? []
  return [
    { value: DEFAULT_VALUE, label: t("superAgent.providerDefault") },
    ...options.map(item => ({ value: item.id, label: item.name })),
  ]
})

const executorEffortOptions = computed(() => {
  const options = executorCatalog.value?.reasoningEfforts?.options ?? []
  return [
    { value: DEFAULT_VALUE, label: t("superAgent.providerDefault") },
    ...options.map(item => ({ value: item.id, label: effortLabel(item.id, item.name) })),
  ]
})

const effectiveModeProvider = computed(() => {
  if (permissionModeProvider.value !== DEFAULT_VALUE) return permissionModeProvider.value
  if (executorProvider.value !== DEFAULT_VALUE) return executorProvider.value
  return ""
})

const permissionModeOptions = computed(() => {
  const options = modeCatalog.value?.modes?.options ?? []
  return [
    { value: DEFAULT_VALUE, label: t("sessionDefaults.unconfigured") },
    ...options.map(item => ({ value: item.id, label: item.name })),
  ]
})

const validationWarnings = computed(() => {
  const reasons = saved.value?.validation.reasons
  if (!reasons) return []
  const categories = showCoordinator.value
    ? (["coordinator", "executor", "permissionMode", "toolApproval"] as const)
    : (["executor", "permissionMode", "toolApproval"] as const)
  return categories
    .filter(category => Boolean(reasons[category]))
    .map(category => ({ category, message: reasons[category]! }))
})

function hydrateDraft(defaults: SessionDefaults): void {
  coordinatorProvider.value = defaults.coordinator?.provider && providerIds.value.has(defaults.coordinator.provider)
    ? defaults.coordinator.provider
    : DEFAULT_VALUE
  coordinatorModel.value = defaults.coordinator?.model ?? DEFAULT_VALUE
  coordinatorEffort.value = defaults.coordinator?.reasoningEffort ?? DEFAULT_VALUE

  executorProvider.value = defaults.executor?.provider && providerIds.value.has(defaults.executor.provider)
    ? defaults.executor.provider
    : DEFAULT_VALUE
  executorModel.value = defaults.executor?.model ?? DEFAULT_VALUE
  executorEffort.value = defaults.executor?.reasoningEffort ?? DEFAULT_VALUE

  permissionModeProvider.value = defaults.permissionMode?.provider && providerIds.value.has(defaults.permissionMode.provider)
    ? defaults.permissionMode.provider
    : (executorProvider.value !== DEFAULT_VALUE ? executorProvider.value : DEFAULT_VALUE)
  permissionMode.value = defaults.permissionMode?.mode ?? DEFAULT_VALUE

  toolApproval.value = defaults.toolApproval === "auto" ? "auto" : "manual"
}

function normalizedModelDraft(provider: string, model: string, effort: string): SessionModelDefault | null {
  if (provider === DEFAULT_VALUE) return null
  return {
    provider,
    ...(model !== DEFAULT_VALUE ? { model } : {}),
    ...(effort !== DEFAULT_VALUE ? { reasoningEffort: effort } : {}),
  }
}

function normalizedPermissionModeDraft(): SessionPermissionModeDefault | null {
  const targetProvider = effectiveModeProvider.value
  if (!targetProvider || permissionMode.value === DEFAULT_VALUE) return null
  return { provider: targetProvider, mode: permissionMode.value }
}

function currentSavedToolApproval(): SessionToolApprovalDefault {
  return saved.value?.defaults.toolApproval === "auto" ? "auto" : "manual"
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

const pendingUpdate = computed<SessionDefaultsUpdate | null>(() => {
  const baseline = saved.value?.defaults ?? {}
  const nextCoordinator = normalizedModelDraft(coordinatorProvider.value, coordinatorModel.value, coordinatorEffort.value)
  const nextExecutor = normalizedModelDraft(executorProvider.value, executorModel.value, executorEffort.value)
  const nextPermissionMode = normalizedPermissionModeDraft()
  const nextToolApproval: SessionToolApprovalDefault | null = toolApproval.value === "auto"
    ? "auto"
    : (baseline.toolApproval !== undefined ? "manual" : null)

  const update: SessionDefaultsUpdate = {}
  // Keep coordinator edits out of classic-mode saves so Owner Agent defaults stay intact.
  if (showCoordinator.value && !sameJson(nextCoordinator, baseline.coordinator ?? null)) {
    update.coordinator = nextCoordinator
  }
  if (!sameJson(nextExecutor, baseline.executor ?? null)) update.executor = nextExecutor
  if (!sameJson(nextPermissionMode, baseline.permissionMode ?? null)) update.permissionMode = nextPermissionMode
  if (toolApproval.value !== currentSavedToolApproval()) {
    update.toolApproval = nextToolApproval
  }
  return Object.keys(update).length ? update : null
})

const hasAnySavedDefaults = computed(() => {
  const defaults = saved.value?.defaults
  if (!defaults) return false
  return Boolean(
    (showCoordinator.value && defaults.coordinator)
    || defaults.executor
    || defaults.permissionMode
    || defaults.toolApproval,
  )
})

async function refreshDefaults(): Promise<void> {
  const rev = ++loadRevision
  if (props.disabled || !props.providers.length) {
    saved.value = null
    loadError.value = ""
    loading.value = false
    return
  }
  loading.value = true
  loadError.value = ""
  saveError.value = ""
  saveStatus.value = ""
  try {
    const snapshot = await agents.loadSessionDefaults({ strict: true })
    if (disposed || rev !== loadRevision) return
    saved.value = snapshot
    hydrateDraft(snapshot?.defaults ?? {})
  } catch (reason) {
    if (disposed || rev !== loadRevision) return
    loadError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (!disposed && rev === loadRevision) loading.value = false
  }
}

async function probeCoordinator(provider: string, model?: string): Promise<void> {
  const rev = ++coordinatorProbeRev
  coordinatorCatalogError.value = ""
  if (provider === DEFAULT_VALUE || !providerIds.value.has(provider) || props.disabled) {
    coordinatorCatalog.value = null
    coordinatorCatalogLoading.value = false
    return
  }
  coordinatorCatalogLoading.value = true
  try {
    const result = await agents.coordinatorOptions(provider, model)
    if (disposed || rev !== coordinatorProbeRev) return
    coordinatorCatalog.value = result
    if (coordinatorModel.value !== DEFAULT_VALUE && !result.models.some(item => item.id === coordinatorModel.value)) {
      coordinatorModel.value = DEFAULT_VALUE
    }
    const validEfforts = coordinatorModel.value === DEFAULT_VALUE
      ? result.defaultReasoningEfforts
      : (result.models.find(item => item.id === coordinatorModel.value)?.reasoningEfforts ?? [])
    if (coordinatorEffort.value !== DEFAULT_VALUE && !validEfforts.includes(coordinatorEffort.value)) {
      coordinatorEffort.value = DEFAULT_VALUE
    }
  } catch (reason) {
    if (disposed || rev !== coordinatorProbeRev) return
    coordinatorCatalog.value = null
    coordinatorCatalogError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (!disposed && rev === coordinatorProbeRev) coordinatorCatalogLoading.value = false
  }
}

async function probeExecutor(provider: string, model?: string): Promise<void> {
  const rev = ++executorProbeRev
  executorCatalogError.value = ""
  if (provider === DEFAULT_VALUE || !providerIds.value.has(provider) || props.disabled) {
    executorCatalog.value = null
    executorCatalogLoading.value = false
    return
  }
  executorCatalogLoading.value = true
  try {
    const result = await agents.agentConfiguration({
      provider,
      ...(model ? { model } : {}),
      cache: true,
      includeMatrix: false,
    })
    if (disposed || rev !== executorProbeRev) return
    executorCatalog.value = result
    if (executorModel.value !== DEFAULT_VALUE && !result.models?.options.some(item => item.id === executorModel.value)) {
      executorModel.value = DEFAULT_VALUE
    }
    if (executorEffort.value !== DEFAULT_VALUE && !result.reasoningEfforts?.options.some(item => item.id === executorEffort.value)) {
      executorEffort.value = DEFAULT_VALUE
    }
    if (effectiveModeProvider.value === provider) {
      modeCatalog.value = result
      if (permissionMode.value !== DEFAULT_VALUE && !result.modes?.options.some(item => item.id === permissionMode.value)) {
        permissionMode.value = DEFAULT_VALUE
      }
    }
  } catch (reason) {
    if (disposed || rev !== executorProbeRev) return
    executorCatalog.value = null
    executorCatalogError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (!disposed && rev === executorProbeRev) executorCatalogLoading.value = false
  }
}

async function probeModeProvider(provider: string): Promise<void> {
  const rev = ++modeProbeRev
  modeCatalogError.value = ""
  if (!provider || !providerIds.value.has(provider) || props.disabled) {
    modeCatalog.value = null
    modeCatalogLoading.value = false
    return
  }
  if (executorCatalog.value?.provider.id === provider) {
    modeCatalog.value = executorCatalog.value
    modeCatalogLoading.value = false
    return
  }
  modeCatalogLoading.value = true
  try {
    const result = await agents.agentConfiguration({
      provider,
      cache: true,
      includeMatrix: false,
    })
    if (disposed || rev !== modeProbeRev) return
    modeCatalog.value = result
    if (permissionMode.value !== DEFAULT_VALUE && !result.modes?.options.some(item => item.id === permissionMode.value)) {
      permissionMode.value = DEFAULT_VALUE
    }
  } catch (reason) {
    if (disposed || rev !== modeProbeRev) return
    modeCatalog.value = null
    modeCatalogError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (!disposed && rev === modeProbeRev) modeCatalogLoading.value = false
  }
}

function onCoordinatorProviderChange(next: string): void {
  saveError.value = ""
  saveStatus.value = ""
  coordinatorProvider.value = next
  coordinatorModel.value = DEFAULT_VALUE
  coordinatorEffort.value = DEFAULT_VALUE
}

function onCoordinatorModelChange(next: string): void {
  saveError.value = ""
  saveStatus.value = ""
  coordinatorModel.value = next
  coordinatorEffort.value = DEFAULT_VALUE
}

function onExecutorProviderChange(next: string): void {
  saveError.value = ""
  saveStatus.value = ""
  const previous = executorProvider.value
  executorProvider.value = next
  executorModel.value = DEFAULT_VALUE
  executorEffort.value = DEFAULT_VALUE
  if (permissionModeProvider.value === previous || permissionModeProvider.value === DEFAULT_VALUE) {
    permissionModeProvider.value = next
    permissionMode.value = DEFAULT_VALUE
  }
}

function onExecutorModelChange(next: string): void {
  saveError.value = ""
  saveStatus.value = ""
  executorModel.value = next
  executorEffort.value = DEFAULT_VALUE
}

function onPermissionModeProviderChange(next: string): void {
  saveError.value = ""
  saveStatus.value = ""
  permissionModeProvider.value = next
  permissionMode.value = DEFAULT_VALUE
}

watchImmediate(
  () => [props.machineId, props.disabled, props.providers.map(provider => provider.id).join(",")] as const,
  () => { void refreshDefaults() },
)

watch(
  () => [showCoordinator.value, coordinatorProvider.value, coordinatorModel.value, props.disabled] as const,
  ([visible, provider, model]) => {
    if (!visible) {
      coordinatorCatalog.value = null
      coordinatorCatalogError.value = ""
      coordinatorCatalogLoading.value = false
      return
    }
    void probeCoordinator(provider, model === DEFAULT_VALUE ? undefined : model)
  },
)

watch(
  () => [executorProvider.value, executorModel.value, props.disabled] as const,
  ([provider, model]) => {
    void probeExecutor(provider, model === DEFAULT_VALUE ? undefined : model)
  },
)

watch(
  () => [effectiveModeProvider.value, props.disabled] as const,
  ([provider]) => { void probeModeProvider(provider) },
)

async function commitUpdate(update: SessionDefaultsUpdate, rethrow = false): Promise<void> {
  saving.value = true
  saveError.value = ""
  saveStatus.value = ""
  try {
    const result = await agents.saveSessionDefaults(update)
    if (disposed) return
    saved.value = result
    hydrateDraft(result.defaults)
    saveStatus.value = t("sessionDefaults.saved")
  } catch (reason) {
    if (disposed) return
    saveError.value = reason instanceof Error ? reason.message : String(reason)
    if (rethrow) throw reason
  } finally {
    if (!disposed) saving.value = false
  }
}

async function onSubmit(): Promise<void> {
  if (saving.value || loading.value || props.disabled) return
  const update = pendingUpdate.value
  if (!update) return
  if (update.toolApproval === "auto") {
    confirmingAutoApprove.value = true
    return
  }
  await commitUpdate(update)
}

async function confirmEnableAutoApprove(): Promise<void> {
  const update = pendingUpdate.value
  if (!update || update.toolApproval !== "auto") return
  await commitUpdate({ ...update, confirmAutoApprove: true }, true)
}

async function clearAllDefaults(): Promise<void> {
  if (saving.value || loading.value || props.disabled) return
  await commitUpdate({
    // Preserve hidden Owner Agent coordinator defaults while classic mode is active.
    ...(showCoordinator.value ? { coordinator: null } : {}),
    executor: null,
    permissionMode: null,
    toolApproval: null,
  })
}
</script>

<template>
  <section :class="hideHeader ? '' : 'mt-8'" :aria-labelledby="resolvedHeadingId" data-session-defaults>
    <div v-if="!hideHeader" class="mb-3 flex flex-wrap items-center justify-between gap-2">
      <div>
        <h2 :id="resolvedHeadingId" class="m-0 text-sm font-semibold text-ui-text">{{ t("sessionDefaults.title") }}</h2>
        <p class="m-0 mt-1 text-[13px] text-ui-text-muted">{{ t("sessionDefaults.description") }}</p>
      </div>
    </div>

    <div v-if="loadError" role="alert" class="mb-4 flex items-center justify-between gap-4 rounded-xl border border-ui-danger/30 bg-ui-danger/5 px-4 py-3 text-sm text-ui-danger">
      <span>{{ loadError }}</span>
      <UiButton type="button" size="sm" :disabled="loading" @click="refreshDefaults">{{ t("folderPicker.retry") }}</UiButton>
    </div>

    <div v-if="validationWarnings.length" role="alert" data-session-defaults-warnings class="mb-4 flex flex-col gap-1.5 rounded-xl border border-ui-warning/40 bg-ui-warning/10 px-4 py-3 text-[13px] text-ui-text">
      <div class="flex items-center gap-2 font-medium text-ui-warning">
        <TriangleAlert :size="15" aria-hidden="true" />
        <span>{{ t("sessionDefaults.staleWarningTitle") }}</span>
      </div>
      <p v-for="warning in validationWarnings" :key="warning.category" class="m-0 text-ui-text-muted">
        {{ warning.message }}
      </p>
    </div>

    <p v-if="loading && !saved" role="status" class="m-0 flex items-center gap-2 py-4 text-sm text-ui-text-muted">
      <LoaderCircle :size="15" class="animate-spin" aria-hidden="true" />{{ t("sessionDefaults.loading") }}
    </p>

    <form v-else :aria-labelledby="resolvedHeadingId" @submit.prevent="onSubmit">
      <div class="ui-card divide-y divide-ui-border-strong">
        <!-- 1. Default Coordinator Model (Owner Agent only) -->
        <fieldset v-if="showCoordinator" class="m-0 border-0 p-0" data-session-defaults-group="coordinator">
          <legend class="sr-only">{{ t("sessionDefaults.coordinator.title") }}</legend>
          <SettingsRow
            :label="t('sessionDefaults.coordinator.title')"
            label-id="defaults-coordinator-label"
            description-id="defaults-coordinator-desc"
          >
            <template #description>
              <span>{{ t("sessionDefaults.coordinator.description") }}</span>
              <span v-if="coordinatorCatalogError" class="mt-1 block text-xs text-ui-danger">{{ coordinatorCatalogError }}</span>
            </template>
            <div class="flex flex-wrap items-center gap-2">
              <UiSelect
                :model-value="coordinatorProvider"
                :options="providerOptions"
                :disabled="disabled || saving"
                name="coordinatorProvider"
                data-defaults-coordinator-provider
                :aria-label="t('sessionDefaults.coordinator.providerLabel')"
                aria-describedby="defaults-coordinator-desc"
                class="w-44"
                @update:model-value="onCoordinatorProviderChange"
              />
              <UiSelect
                v-if="coordinatorProvider !== DEFAULT_VALUE"
                :model-value="coordinatorModel"
                :options="coordinatorModelOptions"
                :disabled="disabled || saving || coordinatorCatalogLoading || coordinatorModelOptions.length <= 1"
                name="coordinatorModel"
                data-defaults-coordinator-model
                :aria-label="t('sessionDefaults.coordinator.modelLabel')"
                class="w-44"
                @update:model-value="onCoordinatorModelChange"
              />
              <UiSelect
                v-if="coordinatorProvider !== DEFAULT_VALUE && coordinatorEffortOptions.length > 1"
                :model-value="coordinatorEffort"
                :options="coordinatorEffortOptions"
                :disabled="disabled || saving || coordinatorCatalogLoading"
                name="coordinatorEffort"
                data-defaults-coordinator-effort
                :aria-label="t('sessionDefaults.coordinator.effortLabel')"
                class="w-36"
                @update:model-value="coordinatorEffort = $event; saveError = ''; saveStatus = ''"
              />
            </div>
          </SettingsRow>
        </fieldset>

        <!-- 2. Default Execution Model -->
        <fieldset class="m-0 border-0 p-0" data-session-defaults-group="executor">
          <legend class="sr-only">{{ t("sessionDefaults.executor.title") }}</legend>
          <SettingsRow
            :label="t('sessionDefaults.executor.title')"
            label-id="defaults-executor-label"
            description-id="defaults-executor-desc"
          >
            <template #description>
              <span>{{ t("sessionDefaults.executor.description") }}</span>
              <span v-if="executorCatalogError" class="mt-1 block text-xs text-ui-danger">{{ executorCatalogError }}</span>
            </template>
            <div class="flex flex-wrap items-center gap-2">
              <UiSelect
                :model-value="executorProvider"
                :options="providerOptions"
                :disabled="disabled || saving"
                name="executorProvider"
                data-defaults-executor-provider
                :aria-label="t('sessionDefaults.executor.providerLabel')"
                aria-describedby="defaults-executor-desc"
                class="w-44"
                @update:model-value="onExecutorProviderChange"
              />
              <UiSelect
                v-if="executorProvider !== DEFAULT_VALUE"
                :model-value="executorModel"
                :options="executorModelOptions"
                :disabled="disabled || saving || executorCatalogLoading || executorModelOptions.length <= 1"
                name="executorModel"
                data-defaults-executor-model
                :aria-label="t('sessionDefaults.executor.modelLabel')"
                class="w-44"
                @update:model-value="onExecutorModelChange"
              />
              <UiSelect
                v-if="executorProvider !== DEFAULT_VALUE && executorEffortOptions.length > 1"
                :model-value="executorEffort"
                :options="executorEffortOptions"
                :disabled="disabled || saving || executorCatalogLoading"
                name="executorEffort"
                data-defaults-executor-effort
                :aria-label="t('sessionDefaults.executor.effortLabel')"
                class="w-36"
                @update:model-value="executorEffort = $event; saveError = ''; saveStatus = ''"
              />
            </div>
          </SettingsRow>
        </fieldset>

        <!-- 3. Default Permission Mode -->
        <fieldset class="m-0 border-0 p-0" data-session-defaults-group="permissionMode">
          <legend class="sr-only">{{ t("sessionDefaults.permissionMode.title") }}</legend>
          <SettingsRow
            :label="t('sessionDefaults.permissionMode.title')"
            label-id="defaults-permission-mode-label"
            description-id="defaults-permission-mode-desc"
          >
            <template #description>
              <span>{{ t("sessionDefaults.permissionMode.description") }}</span>
              <span v-if="modeCatalogError" class="mt-1 block text-xs text-ui-danger">{{ modeCatalogError }}</span>
              <span v-else-if="effectiveModeProvider && !modeCatalogLoading && permissionModeOptions.length <= 1" class="mt-1 block text-xs text-ui-text-muted">
                {{ t("sessionDefaults.permissionMode.noneSupported") }}
              </span>
            </template>
            <div class="flex flex-wrap items-center gap-2">
              <UiSelect
                :model-value="permissionModeProvider"
                :options="providerOptions"
                :disabled="disabled || saving"
                name="permissionModeProvider"
                data-defaults-mode-provider
                :aria-label="t('sessionDefaults.permissionMode.providerLabel')"
                class="w-44"
                @update:model-value="onPermissionModeProviderChange"
              />
              <UiSelect
                :model-value="permissionMode"
                :options="permissionModeOptions"
                :disabled="disabled || saving || !effectiveModeProvider || modeCatalogLoading || permissionModeOptions.length <= 1"
                name="permissionMode"
                data-defaults-permission-mode
                :aria-label="t('sessionDefaults.permissionMode.modeLabel')"
                aria-describedby="defaults-permission-mode-desc"
                class="w-44"
                @update:model-value="permissionMode = $event; saveError = ''; saveStatus = ''"
              />
            </div>
          </SettingsRow>
        </fieldset>

        <!-- 4. Default Tool Authorization (2 options: visible radio controls) -->
        <fieldset class="m-0 border-0 p-0" data-session-defaults-group="toolApproval">
          <legend class="sr-only">{{ t("sessionDefaults.toolApproval.title") }}</legend>
          <SettingsRow
            :label="t('sessionDefaults.toolApproval.title')"
            label-id="defaults-tool-approval-label"
            description-id="defaults-tool-approval-desc"
          >
            <template #description>
              <span>{{ t("sessionDefaults.toolApproval.description") }}</span>
            </template>
            <div class="flex flex-wrap items-center gap-4" role="radiogroup" aria-labelledby="defaults-tool-approval-label" aria-describedby="defaults-tool-approval-desc">
              <div class="inline-flex items-center gap-2">
                <input
                  id="defaults-tool-approval-manual"
                  v-model="toolApproval"
                  type="radio"
                  name="toolApproval"
                  value="manual"
                  data-defaults-approval-manual
                  :disabled="disabled || saving"
                  class="h-4 w-4 accent-[var(--ui-color-accent)]"
                  @change="saveError = ''; saveStatus = ''"
                >
                <label for="defaults-tool-approval-manual" class="cursor-pointer text-[13px] text-ui-text">
                  {{ t("superAgent.manualApproval") }}
                </label>
              </div>
              <div class="inline-flex items-center gap-2">
                <input
                  id="defaults-tool-approval-auto"
                  v-model="toolApproval"
                  type="radio"
                  name="toolApproval"
                  value="auto"
                  data-defaults-approval-auto
                  :disabled="disabled || saving"
                  class="h-4 w-4 accent-[var(--ui-color-accent)]"
                  @change="saveError = ''; saveStatus = ''"
                >
                <label for="defaults-tool-approval-auto" class="cursor-pointer text-[13px] text-ui-text">
                  {{ t("superAgent.autoApproval") }}
                </label>
              </div>
            </div>
          </SettingsRow>
        </fieldset>
      </div>

      <div class="mt-3 flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0 flex-1">
          <p v-if="saveError" role="alert" class="m-0 text-sm text-ui-danger">{{ saveError }}</p>
          <p v-else-if="saveStatus" role="status" class="m-0 text-sm text-ui-text-muted">{{ saveStatus }}</p>
        </div>
        <div class="flex items-center gap-2">
          <UiButton
            v-if="hasAnySavedDefaults"
            type="button"
            variant="ghost"
            data-defaults-clear
            :disabled="disabled || saving || loading"
            @click="clearAllDefaults"
          >
            {{ t("sessionDefaults.clearAll") }}
          </UiButton>
          <UiButton
            type="submit"
            variant="primary"
            data-defaults-save
            :disabled="disabled || saving || loading || !pendingUpdate"
          >
            {{ saving ? t("sessionDefaults.saving") : t("sessionDefaults.save") }}
          </UiButton>
        </div>
      </div>
    </form>

    <ConfirmDialog
      v-if="confirmingAutoApprove"
      :title="t('sessionDefaults.confirmAutoApproveTitle')"
      :description="t('sessionDefaults.confirmAutoApproveDescription')"
      :confirm-label="t('composer.yoloConfirmation.confirm')"
      :confirm="confirmEnableAutoApprove"
      @close="confirmingAutoApprove = false"
    />
  </section>
</template>
