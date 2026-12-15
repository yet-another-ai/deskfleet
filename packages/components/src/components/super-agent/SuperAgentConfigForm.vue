<script setup lang="ts">
import { Cloud, Cpu, LoaderCircle, LogIn, Zap } from "@lucide/vue"
import { computed, ref, shallowRef, useId, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { CentralApi, Machine } from "@deskfleet/client/central"
import { withCentralRequestTrigger } from "@deskfleet/client/reporting-central"
import type { SuperAgentConfig, SuperAgentMode } from "@deskfleet/client/super-agent"
import type { AgentProviderConfig, AgentProviderInput } from "@deskfleet/protocol/provider"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import UiField from "../common/UiField.vue"
import UiSelect from "../common/UiSelect.vue"
import UiSwitch from "../common/UiSwitch.vue"
import ProviderLoginDialog from "../settings/ProviderLoginDialog.vue"

interface ProviderOption { id: string; name: string }

const props = defineProps<{
  teamId: string
  config: SuperAgentConfig
  machines: readonly Machine[]
  localMachineId?: string
  api: Pick<CentralApi, "catalog" | "rpc" | "updateSuperAgentConfig">
  showCancel?: boolean
  portalTo?: HTMLElement
}>()
const emit = defineEmits<{ saved: [config: SuperAgentConfig]; cancel: [] }>()
const { t } = useI18n()
const id = useId()

const mode = ref<SuperAgentMode>(props.config.mode)
const machineId = ref(props.config.byoa?.machineId ?? props.localMachineId ?? props.machines.find(m => m.online)?.id ?? props.machines[0]?.id ?? "")
const providerId = ref(props.config.byoa?.providerId ?? "")
const cwd = ref(props.config.byoa?.cwd ?? "")
const yolo = ref(!!props.config.byoa?.yolo)
const providers = ref<ProviderOption[]>([])
const loadingMachine = ref(false)
const machineLoadError = ref<unknown>()
const saving = ref(false)
const saved = ref(false)
const saveError = ref<unknown>()
const loginTarget = shallowRef<AgentProviderInput | null>(null)
const loginBusy = ref(false)
const loginError = ref<unknown>()
const providerConfigs = shallowRef<AgentProviderConfig[]>([])
const loginCapability = ref<{ available: boolean; authenticated: boolean } | null>(null)
let loginStatusRevision = 0

let discoveryRevision = 0

function syncFromConfig(next: SuperAgentConfig): void {
  mode.value = next.mode
  if (next.byoa) {
    machineId.value = next.byoa.machineId
    providerId.value = next.byoa.providerId
    cwd.value = next.byoa.cwd ?? ""
    yolo.value = !!next.byoa.yolo
  } else {
    yolo.value = false
    if (!machineId.value) {
      machineId.value = props.localMachineId ?? props.machines.find(m => m.online)?.id ?? props.machines[0]?.id ?? ""
    }
  }
}

watch(() => props.config, next => {
  syncFromConfig(next)
  saved.value = false
})

async function loadMachineOptions(targetMachineId: string): Promise<void> {
  const revision = ++discoveryRevision
  if (!targetMachineId) {
    providers.value = []
    loadingMachine.value = false
    machineLoadError.value = undefined
    return
  }
  loadingMachine.value = true
  machineLoadError.value = undefined
  try {
    const machine = props.machines.find(item => item.id === targetMachineId)
    const [catalogResult, liveProvidersResult] = await Promise.allSettled([
      props.api.catalog(props.teamId, targetMachineId),
      machine?.online ? withCentralRequestTrigger(props.api, "background").rpc(props.teamId, targetMachineId, "providerList", {}) : Promise.resolve(undefined),
    ])
    if (revision !== discoveryRevision) return
    const catalog = catalogResult.status === "fulfilled" ? catalogResult.value : undefined
    const live = liveProvidersResult.status === "fulfilled" ? liveProvidersResult.value : undefined
    const list = live?.providers?.length ? live.providers : (catalog?.providers?.providers ?? [])
    providerConfigs.value = live?.providers?.length ? live.providers : []
    providers.value = list.map(item => ({ id: item.id, name: item.name }))
    if (catalogResult.status === "rejected" && liveProvidersResult.status === "rejected") {
      machineLoadError.value = catalogResult.reason
    }
    if (providers.value.length && !providers.value.some(item => item.id === providerId.value)) {
      providerId.value = providers.value[0]!.id
    }
  } finally {
    if (revision === discoveryRevision) loadingMachine.value = false
  }
}

watch([() => mode.value, () => machineId.value, () => props.teamId], ([currentMode, currentMachine]) => {
  if (currentMode === "byoa" && currentMachine) void loadMachineOptions(currentMachine)
}, { immediate: true })

const readonly = computed(() => !props.config.canConfigure)
const machineOptions = computed(() => props.machines.map(machine => {
  const base = machine.id === props.localMachineId ? t("superAgent.thisComputer", { name: machine.name }) : machine.name
  return { value: machine.id, label: machine.online ? base : t("superAgent.machineOfflineOption", { name: base }) }
}))
const providerOptions = computed(() => {
  const list = [...providers.value]
  if (providerId.value && !list.some(item => item.id === providerId.value)) {
    list.unshift({
      id: providerId.value,
      name: props.config.byoa?.providerId === providerId.value && props.config.byoa.providerName
        ? props.config.byoa.providerName
        : providerId.value,
    })
  }
  return list.map(item => ({ value: item.id, label: item.name }))
})

const trimmedCwd = computed(() => cwd.value.trim() || null)

const changed = computed(() => {
  if (mode.value !== props.config.mode) return true
  if (mode.value === "hosted") return false
  const current = props.config.byoa
  return !current
    || current.machineId !== machineId.value
    || current.providerId !== providerId.value
    || (current.cwd ?? null) !== trimmedCwd.value
    || !!current.yolo !== yolo.value
})
const valid = computed(() => mode.value === "hosted" || (!!machineId.value && !!providerId.value))
const selectedMachineName = computed(() => props.machines.find(machine => machine.id === machineId.value)?.name ?? machineId.value)
const canLoginProvider = computed(() => mode.value === "byoa" && !!providerId.value && loginCapability.value?.available === true)
const loginActionLabel = computed(() => t(loginCapability.value?.authenticated ? "providers.setup.relogin" : "providers.setup.login"))

async function refreshLoginStatus(): Promise<void> {
  const revision = ++loginStatusRevision
  loginCapability.value = null
  if (mode.value !== "byoa" || !machineId.value || !providerId.value) return
  try {
    let config = providerConfigs.value.find(item => item.id === providerId.value)
    if (!config || typeof config.template !== "string") {
      const snapshot = await props.api.rpc(props.teamId, machineId.value, "providerList", {})
      if (revision !== loginStatusRevision) return
      providerConfigs.value = snapshot.providers.filter(item => typeof item.template === "string")
      config = providerConfigs.value.find(item => item.id === providerId.value)
    }
    if (!config || config.template === "acp") return
    const { id: _providerId, ...input } = config
    const result = await props.api.rpc(props.teamId, machineId.value, "providerProbe", { provider: input })
    if (revision !== loginStatusRevision) return
    loginCapability.value = {
      available: result.status === "found" && result.loginAvailable,
      authenticated: result.auth === "authenticated",
    }
  } catch {
    if (revision === loginStatusRevision) loginCapability.value = { available: false, authenticated: false }
  }
}

watch([mode, machineId, providerId], () => {
  if (mode.value === "byoa") void refreshLoginStatus()
  else { loginStatusRevision++; loginCapability.value = null }
}, { immediate: true })

async function openLogin(): Promise<void> {
  if (!machineId.value || !providerId.value || loginBusy.value) return
  loginBusy.value = true
  loginError.value = undefined
  try {
    const snapshot = await props.api.rpc(props.teamId, machineId.value, "providerList", {})
    const provider = snapshot.providers.find(item => item.id === providerId.value)
    if (!provider) throw new Error(t("providers.unavailable"))
    const { id: _providerId, ...input } = provider
    loginTarget.value = input
  } catch (error) {
    loginError.value = error
  } finally {
    loginBusy.value = false
  }
}
function closeLogin(): void {
  loginTarget.value = null
  void refreshLoginStatus()
}
function probeProvider(provider: AgentProviderInput) {
  return props.api.rpc(props.teamId, machineId.value, "providerProbe", { provider })
}
function installProvider(provider: AgentProviderInput) {
  return props.api.rpc(props.teamId, machineId.value, "providerInstall", { provider })
}
function loginProvider(provider: AgentProviderInput) {
  return props.api.rpc(props.teamId, machineId.value, "providerLogin", { provider })
}

async function submit(): Promise<void> {
  if (readonly.value || saving.value || !valid.value || !changed.value) return
  saving.value = true
  saveError.value = undefined
  saved.value = false
  try {
    const selectedProvider = providerOptions.value.find(item => item.value === providerId.value)
    const updated = await props.api.updateSuperAgentConfig(props.teamId, mode.value === "byoa"
      ? {
        mode: "byoa",
        byoa: {
          machineId: machineId.value,
          providerId: providerId.value,
          providerName: selectedProvider?.label ?? null,
          cwd: trimmedCwd.value,
          yolo: yolo.value,
        },
      }
      : { mode: "hosted" })
    saved.value = true
    emit("saved", updated)
  } catch (error) {
    saveError.value = error
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <form class="flex flex-col gap-4" @submit.prevent="submit">
    <div class="grid gap-2.5 sm:grid-cols-2" role="radiogroup" :aria-label="t('superAgent.modeLabel')">
      <button
        type="button"
        role="radio"
        :aria-checked="mode === 'hosted'"
        :disabled="readonly || saving"
        data-super-agent-mode="hosted"
        class="flex cursor-pointer flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left ui-motion disabled:cursor-default disabled:op-60"
        :class="mode === 'hosted' ? 'border-ui-accent bg-ui-accent/6' : 'border-ui-border bg-ui-surface hover:bg-ui-hover'"
        @click="mode = 'hosted'; saved = false"
      >
        <span class="flex items-center gap-2 text-sm font-medium">
          <Cloud :size="16" :class="mode === 'hosted' ? 'text-ui-accent' : 'text-ui-text-muted'" aria-hidden="true" />
          {{ t("superAgent.modeCloud") }}
        </span>
        <span class="text-xs leading-4.5 text-ui-text-muted">{{ t("superAgent.modeCloudDescription") }}</span>
        <span v-if="!config.hostedConfigured" class="text-xs text-ui-warning">{{ t("superAgent.modeCloudUnavailable") }}</span>
      </button>
      <button
        type="button"
        role="radio"
        :aria-checked="mode === 'byoa'"
        :disabled="readonly || saving"
        data-super-agent-mode="byoa"
        class="flex cursor-pointer flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left ui-motion disabled:cursor-default disabled:op-60"
        :class="mode === 'byoa' ? 'border-ui-accent bg-ui-accent/6' : 'border-ui-border bg-ui-surface hover:bg-ui-hover'"
        @click="mode = 'byoa'; saved = false"
      >
        <span class="flex items-center gap-2 text-sm font-medium">
          <Cpu :size="16" :class="mode === 'byoa' ? 'text-ui-accent' : 'text-ui-text-muted'" aria-hidden="true" />
          {{ t("superAgent.modeByoa") }}
        </span>
        <span class="text-xs leading-4.5 text-ui-text-muted">{{ t("superAgent.modeByoaDescription") }}</span>
      </button>
    </div>

    <div v-if="mode === 'byoa'" class="ui-card flex flex-col gap-3.5 p-4" data-super-agent-byoa-fields>
      <p v-if="!machines.length" class="m-0 text-sm text-ui-text-muted">{{ t("superAgent.noMachines") }}</p>
      <template v-else>
        <div class="flex flex-col gap-1.5">
          <label :for="`${id}-machine`" class="text-[13px] font-medium">{{ t("superAgent.selectMachine") }}</label>
          <UiSelect
            :id="`${id}-machine`"
            v-model="machineId"
            name="super-agent-machine"
            :options="machineOptions"
            :placeholder="t('superAgent.selectMachinePlaceholder')"
            :disabled="readonly || saving"
            :portal-to="portalTo"
          />
        </div>

        <p v-if="loadingMachine" role="status" class="m-0 flex items-center gap-2 text-xs text-ui-text-muted">
          <LoaderCircle :size="14" class="animate-spin" aria-hidden="true" />{{ t("superAgent.loadingMachineOptions") }}
        </p>
        <ErrorNotice v-if="machineLoadError" :error="machineLoadError" />

        <div class="flex flex-col gap-1.5">
          <label :for="`${id}-provider`" class="text-[13px] font-medium">{{ t("superAgent.selectProvider") }}</label>
          <UiSelect
            v-if="providerOptions.length"
            :id="`${id}-provider`"
            v-model="providerId"
            name="super-agent-provider"
            :options="providerOptions"
            :placeholder="t('superAgent.selectProviderPlaceholder')"
            :disabled="readonly || saving || loadingMachine"
            :portal-to="portalTo"
          />
          <p v-else-if="!loadingMachine" class="m-0 text-xs text-ui-text-muted">{{ t("superAgent.noProviders") }}</p>
          <UiButton v-if="canLoginProvider" type="button" variant="ghost" size="sm" class="w-fit" :disabled="readonly || saving || loadingMachine || loginBusy" data-super-agent-provider-login @click="openLogin">
            <LogIn :size="14" :stroke-width="1.75" aria-hidden="true" />{{ loginActionLabel }}
          </UiButton>
          <ErrorNotice v-if="loginError" :error="loginError" />
        </div>

        <UiField
          v-model="cwd"
          :label="t('superAgent.cwdLabel')"
          :placeholder="t('superAgent.cwdPlaceholder')"
          name="super-agent-cwd"
          :disabled="readonly || saving"
          autocomplete="off"
          spellcheck="false"
        />

        <div class="flex items-start justify-between gap-3 border-t border-ui-border pt-3">
          <div class="flex min-w-0 flex-col gap-0.5">
            <label :for="`${id}-yolo`" class="flex items-center gap-1.5 text-[13px] font-medium">
              <Zap :size="14" :class="yolo ? 'text-ui-accent' : 'text-ui-text-muted'" aria-hidden="true" />
              {{ t("superAgent.yoloLabel") }}
            </label>
            <p class="m-0 text-xs leading-4.5 text-ui-text-muted">{{ t("superAgent.yoloDescription") }}</p>
          </div>
          <UiSwitch
            :id="`${id}-yolo`"
            v-model="yolo"
            name="super-agent-yolo"
            data-super-agent-yolo
            :disabled="readonly || saving"
            class="mt-0.5 shrink-0"
          />
        </div>
      </template>
    </div>

    <p v-if="readonly" class="m-0 text-xs text-ui-text-muted">{{ t("superAgent.configReadOnly") }}</p>
    <ErrorNotice v-if="saveError" :error="saveError" />
    <p v-else-if="saved && !changed" role="status" class="m-0 text-xs text-ui-text-muted">{{ t("superAgent.configSaved") }}</p>

    <div class="flex flex-wrap items-center justify-end gap-2">
      <UiButton v-if="showCancel" type="button" :disabled="saving" @click="emit('cancel')">{{ t("catalog.cancel") }}</UiButton>
      <UiButton v-if="!readonly" type="submit" variant="primary" data-super-agent-config-save :disabled="saving || !valid || !changed">
        {{ t(saving ? "catalog.saving" : "catalog.save") }}
      </UiButton>
    </div>
  </form>
  <ProviderLoginDialog
    v-if="loginTarget"
    :provider="loginTarget"
    :machine-name="selectedMachineName"
    :probe="probeProvider"
    :install="installProvider"
    :login="loginProvider"
    @close="closeLogin"
  />
</template>
