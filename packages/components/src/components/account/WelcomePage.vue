<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import { Bot, Check, ChevronRight, FolderOpen, KeyRound, Monitor, MousePointer2, Network, RotateCcw, ShieldCheck } from "@lucide/vue"
import { useEventListener, whenever } from "@vueuse/core"
import { computed, onBeforeUnmount, ref } from "vue"
import { useI18n } from "vue-i18n"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { DesktopPermissionsState } from "@deskfleet/client/local-agent"
import { readMarketingAttribution, readStoredTelemetryConsent } from "@deskfleet/client/marketing-attribution"
import { DESKTOP_ONBOARDING_PERMISSIONS, type OnboardingPermission, type OnboardingPermissionsState, type OnboardingState, type OnboardingStep } from "@deskfleet/client/onboarding"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { setUserTelemetryConsent, userTelemetryConsent } from "../../services/analytics.ts"
import BrandLogo from "../common/BrandLogo.vue"
import AuvPermissionControls from "../common/AuvPermissionControls.vue"
import WindowsDesktopServiceOnboarding from "./WindowsDesktopServiceOnboarding.vue"

const props = defineProps<{ host: DeskfleetDesktopApi; state: OnboardingState }>()
const emit = defineEmits<{ change: [state: OnboardingState] }>()
const { t } = useI18n()
const session = useAccountSession()!
const onboarding = props.host.onboarding
const firstRun = props.state.step !== "complete"
const step = ref<OnboardingStep>(firstRun && session.account.value.user ? props.state.step : "account")
const pending = ref(false)
const refreshing = ref(false)
const error = ref(session.notice.value)
const permissions = ref<OnboardingPermissionsState>({})
// Permission events can arrive before an older IPC snapshot resolves.
let permissionRevision = 0
let currentBackend = props.state.linuxDesktopBackend
let reconcileNeeded = false
const wayland = computed(() => props.host.platform === "linux" && (
  props.state.linuxDesktopBackend === "wayland"
  || props.state.linuxDesktopBackend === undefined
    && DESKTOP_ONBOARDING_PERMISSIONS.some(kind => props.state.permissionSteps.includes(kind))
))
const permissionSteps = computed(() => props.state.permissionSteps)
const permission = computed(() => permissionSteps.value.find(value => value === step.value))
const localNetwork = computed(() => permission.value === "localNetwork")
const windowsService = computed(() => permission.value === "windowsDesktopService")
const auv = computed(() => permission.value === "auv")
const sharedScreens = computed(() => wayland.value && permission.value === "screenCapture")
const currentPermission = computed(() => permission.value && permission.value !== "localNetwork" && permission.value !== "windowsDesktopService" && permission.value !== "auv" ? permissions.value[`${permission.value}Permission`] : undefined)
const granted = computed(() => ["granted", "not-required"].includes(currentPermission.value?.status ?? ""))
const requesting = computed(() => currentPermission.value?.status === "requesting" || wayland.value
  && DESKTOP_ONBOARDING_PERMISSIONS.some(kind => permissions.value[`${kind}Permission`]?.status === "requesting"))
const canRequest = computed(() => auv.value
  ? permissions.value.auv?.status !== "requesting"
  : windowsService.value
    ? permissions.value.windowsDesktopService?.available === true && !permissions.value.windowsDesktopService.running
    : (!granted.value || sharedScreens.value) && !requesting.value && (!wayland.value
      || !refreshing.value && currentPermission.value?.status !== "checking"))
const canRestart = computed(() => props.host.platform === "darwin" && !!props.host.application)
const permissionMessages = computed(() => `welcome.${wayland.value ? "wayland" : "permissions"}.${permission.value}`)
const steps = computed<OnboardingStep[]>(() => firstRun ? ["account", "machineControl", ...permissionSteps.value] : ["account"])
const icons = { localNetwork: Network, fullDiskAccess: FolderOpen, screenCapture: Monitor, accessibility: MousePointer2, windowsDesktopService: ShieldCheck, auv: Bot, account: KeyRound, machineControl: Monitor, complete: Check }
const currentIndex = computed(() => steps.value.indexOf(step.value))
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
const stepLabel = (value: OnboardingStep) => t(wayland.value && (value === "screenCapture" || value === "accessibility")
  ? `welcome.wayland.${value}.title` : `welcome.steps.${value}`)

function move(next: OnboardingState): void {
  // Keep act/refresh errors when reconcile only records a late Linux backend.
  if (next.step !== step.value) error.value = undefined
  step.value = session.account.value.user ? next.step : "account"
  currentBackend = next.linuxDesktopBackend
  emit("change", next)
}

function noteBackend(value: Partial<DesktopPermissionsState>): void {
  if (firstRun && props.host.platform === "linux" && value.linuxDesktopBackend !== undefined
    && value.linuxDesktopBackend !== currentBackend) reconcileNeeded = true
}

// A retry can connect to X11 after the guide has already opened. Read the
// host's normalized step once permission operations finish; the host owns it.
async function reconcileOnboarding(): Promise<void> {
  if (!onboarding) return
  while (reconcileNeeded && !pending.value && !refreshing.value) {
    reconcileNeeded = false
    refreshing.value = true
    try {
      const next = await onboarding.get()
      if (next.step !== step.value || next.linuxDesktopBackend !== currentBackend) move(next)
    } catch (reason) { error.value = message(reason) }
    finally { refreshing.value = false }
  }
}

async function act(work: () => Promise<void>): Promise<void> {
  if (pending.value || refreshing.value) return
  const previousStep = step.value
  pending.value = true
  error.value = undefined
  try { await work() }
  catch (reason) {
    error.value = message(reason)
    if (firstRun && props.host.platform === "linux") reconcileNeeded = true
  } finally {
    pending.value = false
    await reconcileOnboarding()
    if (step.value !== previousStep) await refreshPermissions()
  }
}

async function submit(): Promise<void> {
  await act(async () => {
    session.notice.value = undefined
    if (!session.account.value.user) await session.signIn()
    if (session.account.value.user && session.site.value?.telemetryEnabled) {
      if (userTelemetryConsent.value) {
        void session.central.updateTelemetryConsent?.({
          consented: true,
          attribution: readMarketingAttribution(true),
        })?.catch(() => {})
      } else if (readStoredTelemetryConsent() === "declined") {
        void session.central.updateTelemetryConsent?.({
          consented: false,
        })?.catch(() => {})
      }
    }
    if (firstRun && onboarding) {
      // A restarted guide may need sign-in again without resetting saved progress.
      const current = await onboarding.get()
      move(current.step === "account" ? await onboarding.advanceAccount() : current)
    } else move({ step: "complete", permissionSteps: [] })
  })
}

async function chooseMachineControl(enabled: boolean): Promise<void> {
  await act(async () => { move(await onboarding!.setMachineControlEnabled(enabled)) })
}

async function refreshPermissions(): Promise<void> {
  if (!onboarding || !permission.value || pending.value || refreshing.value) return
  refreshing.value = true
  const requestedStep = step.value
  const revision = permissionRevision
  try {
    const value = await onboarding.permissions()
    // Host-owned state survives daemon permission events that arrive during the read.
    if (value.windowsDesktopService !== undefined) permissions.value.windowsDesktopService = value.windowsDesktopService
    if (value.auv !== undefined) permissions.value.auv = value.auv
    if (revision === permissionRevision) {
      permissions.value = value
      noteBackend(value)
    }
    if (step.value === requestedStep) error.value = undefined
  } catch (reason) {
    if (step.value === requestedStep) error.value = message(reason)
    if (firstRun && props.host.platform === "linux") reconcileNeeded = true
  } finally {
    refreshing.value = false
    await reconcileOnboarding()
    // A backend change can move a Portal step to the host's AUV step.
    if (step.value !== requestedStep) await refreshPermissions()
  }
}

async function requestPermission(kind: OnboardingPermission): Promise<void> {
  if (!canRequest.value) return
  await act(async () => {
    const revision = ++permissionRevision
    const value = await onboarding!.requestPermission(kind)
    if (kind === "localNetwork") permissions.value.localNetwork = value.localNetwork
    if (kind === "windowsDesktopService") permissions.value.windowsDesktopService = value.windowsDesktopService
    if (kind === "auv") permissions.value.auv = value.auv
    if (revision === permissionRevision) {
      permissions.value = value
      noteBackend(value)
    }
  })
}

async function advancePermission(kind: OnboardingPermission): Promise<void> {
  await act(async () => { move(await onboarding!.advancePermission(kind)) })
}

async function openLocalNetworkSettings(): Promise<void> {
  await act(async () => { await onboarding!.openLocalNetworkSettings() })
}

function restartApplication(): void {
  void props.host.application?.restart().catch(reason => { error.value = message(reason) })
}

whenever(permission, () => { void refreshPermissions() }, { immediate: true })
whenever(() => !session.account.value.user, () => { step.value = "account" })
const unsubscribe = onboarding ? props.host.settings.onChanged(state => {
  if (!DESKTOP_ONBOARDING_PERMISSIONS.some(kind => state[`${kind}Permission`]) && state.linuxDesktopBackend === undefined) return
  ++permissionRevision
  for (const kind of DESKTOP_ONBOARDING_PERMISSIONS) {
    const value = state[`${kind}Permission`]
    if (value) permissions.value[`${kind}Permission`] = value
  }
  noteBackend(state)
  void reconcileOnboarding()
}) : undefined
useEventListener(window, "focus", () => { if (!localNetwork.value) void refreshPermissions() })
onBeforeUnmount(() => { unsubscribe?.() })
</script>

<template>
  <div class="app-drag titlebar-overlay-inset flex h-12 shrink-0 items-center gap-2 px-5 text-[13px] font-medium" :class="host.platform === 'darwin' && 'pl-20'">
    <BrandLogo :size="24" decorative />{{ session.site.value?.siteName ?? 'DeskFleet' }}
  </div>
  <UiScrollArea as="main" class="min-h-0 flex-1" content-class="flex min-h-full flex-col justify-center p-5 sm:p-8">
    <div class="ui-card mx-auto my-auto grid w-full max-w-4xl overflow-hidden md:grid-cols-[0.9fr_1.1fr]">
      <aside class="flex flex-col gap-6 border-b border-ui-border bg-ui-sidebar p-7 md:border-b-0 md:border-r md:p-9">
        <div>
          <BrandLogo :size="52" class="mb-5" />
          <p class="m-0 text-2xl font-semibold tracking-tight">{{ t("welcome.title") }}</p>
          <p class="m-0 mt-3 max-w-xs text-sm leading-relaxed text-ui-text-muted">{{ t(firstRun ? "welcome.description" : "account.signInDescription") }}</p>
        </div>
        <ol class="m-0 flex list-none flex-wrap gap-3 p-0 md:flex-col md:gap-4" :aria-label="t('welcome.progress')">
          <li v-for="(item, index) in steps" :key="item" class="flex items-center gap-3 text-sm" :aria-current="item === step ? 'step' : undefined" :class="item === step ? 'font-medium text-ui-text' : 'text-ui-text-muted'">
            <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-ui-border" :class="item === step && 'bg-ui-canvas shadow-sm'">
              <Check v-if="index < currentIndex" :size="15" aria-hidden="true" />
              <component :is="icons[item]" v-else :size="15" aria-hidden="true" />
            </span>
            {{ stepLabel(item) }}
          </li>
        </ol>
      </aside>
      <section class="flex min-w-0 flex-col justify-center p-7 md:min-h-110 md:p-9">
        <template v-if="step === 'machineControl'">
          <Monitor :size="30" :stroke-width="1.5" class="mb-5 text-ui-text-muted" aria-hidden="true" />
          <p class="m-0 mb-2 text-xs text-ui-text-muted">{{ t("welcome.stepCount", { current: currentIndex + 1, total: steps.length }) }}</p>
          <h1 class="m-0 text-xl font-semibold">{{ t("welcome.machineControl.title") }}</h1>
          <p class="m-0 mt-3 text-sm leading-relaxed text-ui-text-muted">{{ t("welcome.machineControl.description") }}</p>
          <p v-if="error" role="alert" class="m-0 mt-5 break-words text-sm text-ui-danger">{{ error }}</p>
          <div class="mt-6 flex flex-col gap-3">
            <UiButton variant="primary" type="button" :disabled="pending || refreshing" @click="chooseMachineControl(true)">{{ t("welcome.machineControl.enable") }}</UiButton>
            <UiButton type="button" :disabled="pending || refreshing" @click="chooseMachineControl(false)">{{ t("welcome.machineControl.disable") }}</UiButton>
          </div>
          <p class="m-0 mt-5 text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.machineControl.hint") }}</p>
        </template>
        <template v-else-if="permission">
          <ShieldCheck :size="30" :stroke-width="1.5" class="mb-5 text-ui-text-muted" aria-hidden="true" />
          <p class="m-0 mb-2 text-xs text-ui-text-muted">{{ t("welcome.stepCount", { current: currentIndex + 1, total: steps.length }) }}</p>
          <h1 class="m-0 text-xl font-semibold">{{ stepLabel(permission) }}</h1>
          <WindowsDesktopServiceOnboarding
            v-if="windowsService"
            :service="permissions.windowsDesktopService"
            :pending="pending"
            :refreshing="refreshing"
            :error="error"
            @request="requestPermission('windowsDesktopService')"
            @refresh="refreshPermissions"
            @advance="advancePermission('windowsDesktopService')"
          />
          <AuvPermissionControls
            v-else-if="auv"
            :state="permissions.auv"
            :pending="pending"
            :refreshing="refreshing"
            :error="error"
            onboarding
            @request="requestPermission('auv')"
            @refresh="refreshPermissions"
            @advance="advancePermission('auv')"
          />
          <template v-else>
            <p class="m-0 mt-3 text-sm leading-relaxed text-ui-text-muted">{{ t(`${permissionMessages}.description`) }}</p>
            <div class="my-6 rounded-lg border border-ui-border bg-ui-sidebar p-4">
              <p class="m-0 text-xs font-medium">{{ t(wayland ? "welcome.wayland.dialog" : "welcome.systemSettings") }}</p>
              <p class="m-0 mt-2 text-sm leading-relaxed" :class="sharedScreens ? 'font-medium text-ui-text' : 'text-ui-text-muted'">{{ t(`${permissionMessages}.${wayland ? 'instructions' : 'path'}`) }}</p>
              <p v-if="sharedScreens" class="m-0 mt-2 text-sm leading-relaxed text-ui-text-muted">{{ t("welcome.wayland.screenCapture.selection") }}</p>
              <p v-if="localNetwork" class="m-0 mt-3 text-xs leading-relaxed text-ui-text-muted">{{ t(`${permissionMessages}.instructions`) }}</p>
              <p v-else-if="wayland" class="m-0 mt-3 text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.wayland.shared") }}</p>
              <p v-else-if="permission === 'accessibility' && !granted" class="m-0 mt-3 text-xs font-medium leading-relaxed text-ui-text">{{ t(`${permissionMessages}.restart`) }}</p>
              <p v-else-if="permission !== 'accessibility'" class="m-0 mt-3 text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.permissionRestart") }}</p>
              <p v-if="wayland && permission === 'accessibility'" class="m-0 mt-2 text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.wayland.changeScreensLater") }}</p>
            </div>
            <p role="status" class="m-0 mb-4 text-sm" :class="granted ? 'text-ui-text' : 'text-ui-text-muted'">
              {{ t(localNetwork ? `${permissionMessages}.status.${permissions.localNetwork ?? 'not-requested'}` : wayland && requesting ? 'welcome.wayland.requesting' : `welcome.permissionStatus.${currentPermission?.status ?? 'checking'}`) }}
            </p>
            <p v-if="error || currentPermission?.error" role="alert" class="m-0 mb-4 break-words text-sm text-ui-danger">{{ error || currentPermission?.error }}</p>
            <p v-if="sharedScreens && granted" class="m-0 mb-3 text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.wayland.screenCapture.reselectHint") }}</p>
            <div class="flex flex-wrap gap-2">
              <template v-if="localNetwork">
                <UiButton v-if="permissions.localNetwork !== 'not-required'" type="button" :disabled="pending || refreshing" @click="requestPermission(permission)">{{ t(`${permissionMessages}.request`) }}</UiButton>
                <UiButton type="button" :disabled="pending || refreshing" @click="openLocalNetworkSettings">{{ t(`${permissionMessages}.openSettings`) }}</UiButton>
              </template>
              <template v-else>
                <UiButton v-if="sharedScreens" :variant="granted ? 'default' : 'primary'" type="button" :disabled="pending || refreshing || !canRequest" @click="requestPermission(permission)">{{ t(`welcome.wayland.screenCapture.${granted ? 'reselect' : 'choose'}`) }}</UiButton>
                <UiButton variant="primary" v-else-if="!granted" type="button" :disabled="pending || refreshing || !canRequest" @click="requestPermission(permission)">{{ t(wayland ? "welcome.wayland.retry" : "welcome.openSettings") }}</UiButton>
                <UiButton type="button" :disabled="pending || refreshing" @click="refreshPermissions">{{ t(refreshing ? "welcome.checking" : "welcome.checkAgain") }}</UiButton>
              </template>
              <UiButton v-if="canRestart" type="button" :disabled="pending || refreshing" @click="restartApplication"><RotateCcw :size="14" aria-hidden="true" />{{ t("common.restartDeskFleet") }}</UiButton>
              <UiButton variant="primary" v-if="localNetwork || granted" type="button" class="ml-auto" :disabled="pending || refreshing" @click="advancePermission(permission)">{{ t("welcome.continue") }}<ChevronRight :size="15" aria-hidden="true" /></UiButton>
            </div>
            <template v-if="!granted">
              <p class="m-0 mt-5 text-xs leading-relaxed text-ui-text-muted">{{ t(`${permissionMessages}.skip`) }}</p>
              <button type="button" class="mt-3 w-fit cursor-pointer border-0 bg-transparent p-0 text-sm text-ui-text-muted underline underline-offset-4 disabled:cursor-default disabled:opacity-50" :disabled="pending || refreshing || requesting" @click="advancePermission(permission)">{{ t("welcome.skip") }}</button>
            </template>
          </template>
        </template>
        <form v-else class="flex flex-col gap-5" @submit.prevent="submit">
          <div>
            <h1 class="m-0 text-xl font-semibold">{{ t("account.signIn") }}</h1>
            <p class="m-0 mt-3 text-sm leading-relaxed text-ui-text-muted">{{ t("account.signInDescription") }}</p>
          </div>
          <label v-if="session.site.value?.telemetryEnabled" class="flex cursor-pointer items-start gap-3 rounded-lg border border-ui-border bg-ui-sidebar p-3.5 text-sm">
            <input
              type="checkbox"
              name="telemetry-consent"
              class="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-ui-accent"
              :checked="userTelemetryConsent"
              @change="setUserTelemetryConsent(($event.target as HTMLInputElement).checked)"
            />
            <span class="min-w-0">
              <span class="block font-medium text-ui-text">{{ t("welcome.telemetryConsent") }}</span>
              <span class="mt-1 block text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.telemetryConsentDescription") }}</span>
            </span>
          </label>
          <p v-if="error" role="alert" class="m-0 break-words text-sm text-ui-danger">{{ error }}</p>
          <UiButton variant="primary" class="min-h-9 text-sm" type="submit" :disabled="pending || refreshing">
            {{ session.account.value.user ? t("welcome.continueAs", { name: session.account.value.user.name }) : t(pending ? "account.signingIn" : "account.continueSignIn") }}
          </UiButton>
        </form>
      </section>
    </div>
  </UiScrollArea>
</template>
