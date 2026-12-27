<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import { ChevronRight, LoaderCircle, RotateCw } from "@lucide/vue"
import { useTimeoutFn, watchImmediate } from "@vueuse/core"
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentProviderInput, ProviderProbeResult } from "@deskfleet/protocol/provider"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import { useTerminalsStore } from "../../stores/terminals.ts"
import LiveTerminal, { type TerminalConnection } from "../terminal/LiveTerminal.vue"
import { providerFailureLine, setupOutputContext } from "./provider-setup-failure.ts"

const props = defineProps<{
  provider: AgentProviderInput | null
  machineName: string
  disabled?: boolean
  /** Start sign-in as soon as discovery finds a login-capable executable. */
  autoLogin?: boolean
  probe(provider: AgentProviderInput): Promise<ProviderProbeResult>
  install(provider: AgentProviderInput): Promise<TerminalSummary>
  login(provider: AgentProviderInput): Promise<TerminalSummary>
}>()
const emit = defineEmits<{ busy: [value: boolean]; resolved: [path: string | undefined]; binaryPath: [path: string]; editPath: [] }>()
const { t } = useI18n()
const terminals = useTerminalsStore()
const result = ref<ProviderProbeResult | null>(null)
const probing = ref(false)
const probeError = ref<string | null>(null)
const error = ref<string | null>(null)
/** A setup terminal that exited unsuccessfully, shown as a friendly alert rather than a status code. */
const terminalFailure = ref<{ kind: "install" | "login"; exitCode?: number } | null>(null)
/** The tail of a failed setup terminal, extracted once its replayed output has finished parsing. */
const failureOutput = ref("")
/** The failure alert carries the transcript, so the terminal only stays mounted until it is captured. */
const outputCaptured = ref(false)
const starting = ref(false)
const finishing = ref(false)
const stopping = ref(false)
const terminalConnection = ref<string | null>(null)
const operation = ref<{ kind: "install" | "login"; terminal: TerminalSummary; completed: boolean } | null>(null)
const terminalView = useTemplateRef<InstanceType<typeof LiveTerminal>>("terminalView")
/** The terminal stays mounted while setup runs so its output can be captured, but only appears after success. */
const terminalVisible = ref(false)
const autoLoginPending = ref(Boolean(props.autoLogin))
const busy = computed(() => starting.value || finishing.value || stopping.value || !!(operation.value && !operation.value.completed))
const running = computed(() => starting.value || !!(operation.value && !operation.value.completed))
const terminal = computed(() => {
  const active = operation.value
  return active && (terminals.sessions.find(value => value.id === active.terminal.id) ?? active.terminal)
})
const custom = computed(() => props.provider?.template === "acp")
const actionsDisabled = computed(() => busy.value || probing.value || !!props.disabled)
const canInstall = computed(() => !custom.value && !!result.value?.installable)
const canLogin = computed(() => !custom.value && result.value?.status === "found" && result.value.loginAvailable)
const canSetPath = computed(() => !!result.value && result.value.status !== "found" && !canInstall.value)

/** One summary line for the probe, phrased for the person configuring the agent rather than for debugging. */
const summary = computed((): { tone: "success" | "warning" | "danger" | "muted"; title: string; detail?: string } | null => {
  if (probeError.value) return { tone: "danger", title: t("providers.setup.probeFailed", { machine: props.machineName }), detail: probeError.value }
  const found = result.value
  if (!found) return null
  if (found.status === "found") {
    if (!custom.value && found.auth === "unauthenticated") return { tone: "warning", title: t("providers.setup.signedOut"), detail: t("providers.setup.signedOutDetail") }
    const ready = custom.value || found.auth === "authenticated"
    return { tone: "success", title: t(ready ? "providers.setup.ready" : "providers.setup.installed"), detail: found.version }
  }
  if (found.status === "invalid") return { tone: "danger", title: t("providers.setup.invalid"), detail: found.message }
  return {
    tone: "muted", title: t("providers.setup.missing"),
    detail: found.installable && !custom.value ? t("providers.setup.missingDetail", { machine: props.machineName }) : found.installMessage,
  }
})
const dot = { success: "text-ui-success", warning: "text-ui-warning", danger: "text-ui-danger", muted: "text-ui-text-faint" }
/** Lead with what happened and the provider's own message; keep the exit status and remaining output in details. */
const setupFailure = computed(() => {
  const failure = terminalFailure.value
  if (!failure) return null
  const login = failure.kind === "login"
  const detail = providerFailureLine(failureOutput.value)
  return {
    title: t(login ? "providers.setup.loginFailedTitle" : "providers.setup.installFailedTitle"),
    description: t(login ? "providers.setup.loginFailedDescription" : "providers.setup.installFailedDescription"),
    detail,
    output: setupOutputContext(failureOutput.value, detail),
    exitCode: failure.exitCode ?? t("providers.setup.unknownExit"),
  }
})
let revision = 0
let disposed = false
let resumeProbe = false
const { start: scheduleProbe, stop: cancelProbe } = useTimeoutFn(() => { void probe() }, 300, { immediate: false })

/** Detach reactive proxies before provider input crosses an IPC boundary. */
function providerInput(provider: AgentProviderInput): AgentProviderInput {
  return { ...provider, env: { ...provider.env } }
}

watchImmediate(busy, value => emit("busy", value), { flush: "sync" })

async function probe(installed = false): Promise<void> {
  cancelProbe()
  const current = props.provider
  // A disabled or missing provider never starts the request, so a debounced call must not leave the spinner up.
  if (!current || props.disabled || disposed) {
    probing.value = false
    return
  }
  const provider = providerInput(current)
  const request = ++revision
  probing.value = true
  result.value = null
  probeError.value = null
  try {
    // A missing custom path must not hide a successful install in the vendor's default location.
    const found = await props.probe(installed ? { ...provider, binaryPath: undefined } : provider)
    if (request !== revision || disposed) return
    result.value = found
    // After install rediscovery, drop a custom pin only when recheck proves it unusable.
    // Isolate this check so a pin probe exception cannot erase install success or clear a
    // still-valid pin. Clear before emitting resolved: Binary Path updates reset the placeholder.
    if (installed && found.status === "found" && provider.binaryPath) {
      try {
        const pinned = await props.probe(provider)
        if (request !== revision || disposed) return
        if (pinned.status !== "found") emit("binaryPath", "")
      } catch {
        // Inconclusive: keep the pin. A thrown probe is not evidence that it stopped working.
      }
    }
    emit("resolved", found.status === "found" ? found.binaryPath : undefined)
    if (installed && found.status !== "found") error.value = t("providers.setup.installNotFound")
  } catch (reason) {
    if (request === revision && !disposed) probeError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (request === revision && !disposed) probing.value = false
  }
}

watchImmediate(() => [props.provider?.template, props.provider?.binaryPath, JSON.stringify(props.provider?.env), props.disabled, props.provider != null, props.provider?.inheritShellEnvironment] as const, (value, previous) => {
  if (previous && value.every((item, index) => item === previous[index])) return
  // Install finishing may clear a broken custom path; do not treat that as a new probe request.
  if (finishing.value && operation.value?.kind === "install") return
  // An invalid environment row drops the provider until its name is valid. Keep the last probe and rediscover when it returns.
  if (previous && !value[4] && previous[4]) {
    revision++
    cancelProbe()
    probing.value = false
    resumeProbe = true
    return
  }
  // Test connection disables this card without changing the launch settings it is checking.
  // Cancel the debounce too: the timer would otherwise call probe while disabled and leave probing set.
  if (previous && value[0] === previous[0] && value[1] === previous[1] && value[2] === previous[2] && value[4] === previous[4] && value[5] === previous[5] && value[3] !== previous[3]) {
    cancelProbe()
    probing.value = false
    return
  }
  revision++
  cancelProbe()
  const resumed = resumeProbe
  resumeProbe = false
  const templateChanged = !resumed && (!previous || value[0] !== previous[0])
  const binaryChanged = !resumed && previous != null && value[1] !== previous[1]
  if (templateChanged || binaryChanged || !value[4]) {
    result.value = null
    probing.value = false
    probeError.value = null
    emit("resolved", undefined)
  } else probeError.value = null
  if (!busy.value) { error.value = null; terminalFailure.value = null; failureOutput.value = ""; outputCaptured.value = false; terminalVisible.value = false; operation.value = null; terminalConnection.value = null }
  if (!value[4] || props.disabled || busy.value) return
  if (templateChanged || (previous != null && value[3] !== previous[3])) void probe()
  else {
    probing.value = true
    scheduleProbe()
  }
}, { flush: "sync" })

async function start(kind: "install" | "login"): Promise<void> {
  if (actionsDisabled.value || !props.provider || !(kind === "install" ? canInstall.value : canLogin.value)) return
  autoLoginPending.value = false
  const current = providerInput(props.provider)
  const provider = { ...current, binaryPath: kind === "login" ? result.value!.binaryPath : current.binaryPath }
  starting.value = true
  error.value = null
  terminalFailure.value = null
  failureOutput.value = ""
  outputCaptured.value = false
  terminalVisible.value = false
  terminalConnection.value = null
  operation.value = null
  try {
    const summary = await props[kind](provider)
    if (!disposed) operation.value = { kind, terminal: summary, completed: false }
  } catch (reason) {
    if (!disposed) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally { if (!disposed) starting.value = false }
}

watch(terminal, async summary => {
  const active = operation.value
  if (!active || active.completed || !summary || summary.status === "running" || stopping.value) return
  active.completed = true
  finishing.value = true
  if (summary.status === "exited" && summary.exitCode === 0) {
    // Reveal the captured transcript now that the setup command finished successfully.
    terminalVisible.value = true
    await probe(active.kind === "install")
  } else if (summary.status === "interrupted") {
    error.value = t("providers.setup.interrupted")
    operation.value = null
  } else {
    terminalFailure.value = {
      kind: active.kind,
      ...(summary.exitCode === undefined ? {} : { exitCode: summary.exitCode }),
    }
    // Capture the parsed buffer before the terminal unmounts with its operation.
    if (!outputCaptured.value) {
      const snapshot = terminalView.value?.snapshot
      capture(typeof snapshot === "function" ? snapshot() : "")
    }
    operation.value = null
  }
  if (!disposed) finishing.value = false
}, { deep: true })

function capture(output: string): void {
  failureOutput.value = output
  outputCaptured.value = true
  // Hide the terminal replay: the alert keeps the full transcript in details instead.
  if (!disposed && terminalFailure.value) operation.value = null
}

watch([result, probing], () => {
  if (!autoLoginPending.value || probing.value || !result.value) return
  autoLoginPending.value = false
  if (canLogin.value && !actionsDisabled.value) void start("login")
})

async function stop(): Promise<void> {
  const active = operation.value
  if (!active || active.completed || stopping.value) return
  stopping.value = true
  error.value = null
  try {
    await terminals.hangup(active.terminal.id)
    if (disposed) return
    active.completed = true
    operation.value = null
    await probe()
  } catch (reason) {
    if (!disposed) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally { if (!disposed) stopping.value = false }
}

function connection(state: TerminalConnection, label: string): void {
  terminalConnection.value = state === "error" || state === "disconnected" ? label : null
}

onBeforeUnmount(() => { disposed = true; revision++; cancelProbe() })
</script>

<template>
  <section class="flex flex-col rounded-xl border border-ui-border text-sm" :aria-label="t('providers.setup.title', { machine: machineName })" data-provider-setup>
    <div class="flex min-h-14 shrink-0 flex-wrap items-center gap-3 px-3.5 py-2.5 sm:flex-nowrap">
      <template v-if="probing">
        <LoaderCircle :size="14" :stroke-width="2" class="shrink-0 animate-spin text-ui-text-muted" aria-hidden="true" />
        <p role="status" class="m-0 min-w-0 flex-1 text-ui-text-muted">{{ t("providers.setup.probing", { machine: machineName }) }}</p>
      </template>
      <template v-else-if="summary">
        <span class="ui-status-dot h-2 w-2" :class="dot[summary.tone]" aria-hidden="true" />
        <div role="status" class="min-w-0 flex-1" :data-provider-status="probeError ? 'error' : result?.status">
          <p class="m-0 font-medium" :title="result?.binaryPath">{{ summary.title }}</p>
          <p v-if="summary.detail" class="m-0 mt-0.5 break-words text-xs text-ui-text-muted" data-provider-status-detail>{{ summary.detail }}</p>
        </div>
      </template>
      <p v-else class="m-0 min-w-0 flex-1 text-ui-text-muted">{{ t("providers.setup.unavailable") }}</p>
      <!-- The running operation owns the card's only action, Stop, until it finishes. -->
      <div v-if="!running" class="flex w-full shrink-0 items-center justify-end gap-1.5 sm:w-auto">
        <UiButton variant="ghost" size="icon" :label="t('providers.setup.refresh')" :disabled="actionsDisabled || !provider" data-provider-probe @click="probe()"><RotateCw :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        <UiButton variant="ghost" size="sm" v-if="canSetPath" type="button" class="cursor-pointer hover:bg-ui-hover" :disabled="busy || disabled" data-provider-set-path @click="emit('editPath')">{{ t("providers.setup.setPath") }}</UiButton>
        <UiButton v-if="canInstall" type="button" :variant="result?.status === 'found' ? 'ghost' : 'default'" :size="result?.status === 'found' ? 'sm' : 'default'" :disabled="actionsDisabled" data-provider-install @click="start('install')">{{ t(result?.status === "found" ? "providers.setup.reinstall" : "providers.setup.install") }}</UiButton>
        <UiButton v-if="canLogin" :variant="result?.auth === 'authenticated' ? 'ghost' : 'default'" :size="result?.auth === 'authenticated' ? 'sm' : 'default'" :disabled="actionsDisabled" data-provider-login @click="start('login')">{{ t(result?.auth === "authenticated" ? "providers.setup.relogin" : "providers.setup.login") }}</UiButton>
      </div>
    </div>
    <div v-if="setupFailure" role="alert" class="border-t border-ui-border bg-ui-danger/5 px-3.5 py-2.5" data-provider-setup-error>
      <p class="m-0 text-[13px] font-medium text-ui-danger">{{ setupFailure.title }}</p>
      <p class="m-0 mt-1 text-[13px] leading-relaxed text-ui-text-muted">{{ setupFailure.description }}</p>
      <p v-if="setupFailure.detail" class="m-0 mt-1.5 whitespace-pre-wrap break-words font-mono text-xs text-ui-text" data-provider-error-detail>{{ setupFailure.detail }}</p>
      <details class="group mt-2 text-xs text-ui-text-muted">
        <summary class="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm outline-offset-2 ui-motion hover:text-ui-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-ui-accent">
          <ChevronRight :size="13" class="shrink-0 ui-motion duration-[var(--ui-duration-base)] group-open:rotate-90" aria-hidden="true" />
          {{ t("providers.setup.details") }}
        </summary>
        <div class="mt-2 rounded-md bg-ui-canvas/70 p-2" data-provider-error-output>
          <p class="m-0 text-[11px]">{{ t("providers.setup.exitCode", { code: setupFailure.exitCode }) }}</p>
          <pre v-if="setupFailure.output" class="m-0 mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">{{ setupFailure.output }}</pre>
        </div>
      </details>
    </div>
    <p v-else-if="error" role="alert" class="m-0 border-t border-ui-border px-3.5 py-2.5 whitespace-pre-wrap break-words text-[13px] text-ui-danger">{{ error }}</p>
    <template v-if="running || operation">
      <div class="flex flex-col gap-2.5 border-t border-ui-border px-3.5 py-3" data-provider-operation>
        <div class="flex min-h-7 items-center gap-2">
          <LoaderCircle v-if="running" :size="14" :stroke-width="2" class="shrink-0 animate-spin text-ui-text-muted" aria-hidden="true" />
          <p role="status" class="m-0 min-w-0 flex-1 text-[13px] text-ui-text-muted">
            {{ starting ? t("providers.setup.starting") : running ? t(operation?.kind === "install" ? "providers.setup.installing" : "providers.setup.loggingIn") : t("providers.setup.output") }}
          </p>
          <UiButton v-if="operation" variant="ghost" size="sm" type="button" :disabled="stopping" :aria-expanded="terminalVisible" data-provider-output-toggle @click="terminalVisible = !terminalVisible">{{ t(terminalVisible ? "providers.setup.hideOutput" : "providers.setup.showOutput") }}</UiButton>
          <UiButton v-if="operation && !operation.completed" type="button" :disabled="stopping" data-provider-stop @click="stop">{{ t("providers.setup.stop") }}</UiButton>
        </div>
        <p v-if="(provider?.template === 'pi' || provider?.template === 'omp') && operation?.kind === 'login' && !operation.completed" class="m-0 text-xs text-ui-text-muted" data-provider-login-hint>{{ t("providers.setup.interactiveLoginHint") }}</p>
        <p v-if="provider?.template === 'codebuddy' && operation?.kind === 'login' && !operation.completed" class="m-0 text-xs text-ui-text-muted" data-provider-login-hint>{{ t("providers.setup.codebuddyLoginHint") }}</p>
        <p v-if="terminalConnection" role="alert" class="m-0 text-xs text-ui-danger">{{ terminalConnection }}</p>
        <div v-if="operation" v-show="terminalVisible" class="flex min-h-56 flex-1 overflow-hidden rounded-lg border border-ui-border" data-provider-terminal>
          <LiveTerminal ref="terminalView" :key="operation.terminal.id" :terminal-id="operation.terminal.id" capture-output @connection="connection" @settled="capture" />
        </div>
      </div>
    </template>
  </section>
</template>
