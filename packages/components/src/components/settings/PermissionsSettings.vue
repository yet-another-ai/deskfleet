<script setup lang="ts">
import { DESKTOP_ONBOARDING_PERMISSIONS, onboardingPermissions, type OnboardingPermission, type OnboardingPermissionsState } from "@deskfleet/client/onboarding"
import type { DesktopPermissionsState } from "@deskfleet/client/local-agent"
import {
  devicePermissionFromNotification,
  devicePermissionKinds,
  hasPermissionsSettings,
  type DevicePermissionKind,
  type DevicePermissionState,
} from "@deskfleet/client/permissions"
import { AudioLines, Bell, Bot, FolderOpen, Mic, Monitor, MousePointer2, Network, RefreshCw, RotateCcw } from "@lucide/vue"
import { useEventListener } from "@vueuse/core"
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue"
import { useI18n } from "vue-i18n"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { devicePermissionsApiKey, useOptionalPluginService } from "../../sdk/index.ts"
import { useFeatureGate } from "../../services/analytics.ts"
import UiButton from "../common/UiButton.vue"
import AuvPermissionControls from "../common/AuvPermissionControls.vue"
import WindowsDesktopServiceSettings from "./WindowsDesktopServiceSettings.vue"

const client = usePlatformClient()
const onboarding = client.onboarding
const devicePermissions = useOptionalPluginService(devicePermissionsApiKey)
const pushNotificationsEnabled = useFeatureGate("mobile_push_notifications")
const { t } = useI18n()
type SystemPermission = Exclude<OnboardingPermission, "windowsDesktopService">
const systemPermissions = (steps: readonly OnboardingPermission[]) => steps.filter((kind): kind is SystemPermission => kind !== "windowsDesktopService")
const windowsServiceAvailable = client.platform === "win32" && !!client.windowsDesktopService
const windowsServiceEnabled = ref(false)
const hasWindowsService = computed(() => windowsServiceAvailable && windowsServiceEnabled.value)
const windowsService = ref<InstanceType<typeof WindowsDesktopServiceSettings>>()
const permissionSteps = ref<readonly SystemPermission[]>([])
const permissions = ref<OnboardingPermissionsState>({})
const backend = ref<DesktopPermissionsState["linuxDesktopBackend"]>()
const deviceStates = ref<Partial<Record<DevicePermissionKind, DevicePermissionState>>>({})
const devicePending = ref<Partial<Record<DevicePermissionKind, boolean>>>({})
const refreshing = ref(false)
const deviceRefreshing = ref(false)
const pending = ref(false)
const error = ref<string>()
let revision = 0
const deviceRevisions = new Map<DevicePermissionKind, number>()

const deviceKinds = computed(() => devicePermissionKinds(client, {
  devicePermissions,
  mobilePushEnabled: pushNotificationsEnabled.value,
  exclude: permissionSteps.value,
}))
const available = computed(() => hasPermissionsSettings(client, {
  devicePermissions,
  mobilePushEnabled: pushNotificationsEnabled.value,
}))
const anyDevicePending = computed(() => Object.values(devicePending.value).some(Boolean))
const busy = computed(() => refreshing.value || pending.value || deviceRefreshing.value || anyDevicePending.value)
const hasAnyPermission = computed(() => permissionSteps.value.length > 0 || deviceKinds.value.length > 0 || hasWindowsService.value)
const wayland = computed(() => client.platform === "linux" && backend.value === "wayland")
const sharedRequest = computed(() => wayland.value && DESKTOP_ONBOARDING_PERMISSIONS.some(kind => permissions.value[`${kind}Permission`]?.status === "requesting"))
const icons = { localNetwork: Network, fullDiskAccess: FolderOpen, screenCapture: Monitor, accessibility: MousePointer2, auv: Bot }
const deviceIcons = { notifications: Bell, microphone: Mic, speechRecognition: AudioLines, localNetwork: Network, screenCapture: Monitor }
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
const details = (kind: SystemPermission) => `welcome.${wayland.value ? "wayland" : "permissions"}.${kind}`
const label = (kind: SystemPermission) => t(kind === "auv" ? "welcome.steps.auv" : wayland.value ? `${details(kind)}.title` : `welcome.steps.${kind}`)
const desktopPermission = (kind: SystemPermission) => kind === "localNetwork" || kind === "auv" ? undefined : permissions.value[`${kind}Permission`]
const granted = (kind: SystemPermission) => ["granted", "not-required"].includes(desktopPermission(kind)?.status ?? "")
const sharedScreens = (kind: SystemPermission) => wayland.value && kind === "screenCapture"
const requesting = (kind: SystemPermission) => kind === "auv"
  ? permissions.value.auv?.status === "requesting"
  : sharedRequest.value || desktopPermission(kind)?.status === "requesting"
const canRequest = (kind: SystemPermission) => !busy.value && (!granted(kind) || sharedScreens(kind)) && !requesting(kind)
  && (!wayland.value || desktopPermission(kind)?.status !== "checking")
const canRestart = client.platform === "darwin" && !!client.application

function ownsDeviceKind(kind: DevicePermissionKind): boolean {
  return Boolean(devicePermissions?.supported().includes(kind))
}

function deviceState(kind: DevicePermissionKind): DevicePermissionState {
  return deviceStates.value[kind] ?? { status: "checking" }
}

function deviceGranted(kind: DevicePermissionKind): boolean {
  const status = deviceState(kind).status
  return status === "granted" || status === "not-required"
}

function deviceDescription(kind: DevicePermissionKind): string {
  if (client.mobile && (kind === "notifications" || kind === "microphone")) {
    return t(`permissionsSettings.device.${kind}.mobileDescription`)
  }
  return t(`permissionsSettings.device.${kind}.description`)
}

function deviceStatusText(kind: DevicePermissionKind): string {
  const status = devicePending.value[kind] ? "requesting" : deviceState(kind).status
  if (kind === "localNetwork") {
    if (status === "attempted" || status === "unavailable" || status === "not-required") {
      return t(`welcome.permissions.localNetwork.status.${status}`)
    }
    if (status === "default" || status === "checking") {
      return t("welcome.permissions.localNetwork.status.not-requested")
    }
  }
  if (kind === "notifications" && (status === "default" || status === "granted" || status === "denied" || status === "unsupported")) {
    return t(`settings.mobileNotificationPermissionStatus.${status}`)
  }
  return t(`permissionsSettings.device.status.${status}`)
}

function canRequestDevice(kind: DevicePermissionKind): boolean {
  if (busy.value) return false
  if (!ownsDeviceKind(kind) && !(kind === "notifications" && client.settings.requestNotificationPermission)) return false
  const status = deviceState(kind).status
  if (kind === "localNetwork") return status !== "not-required" && status !== "granted"
  return status === "default" || status === "error"
}

function canOpenDeviceSettings(kind: DevicePermissionKind): boolean {
  if (busy.value) return false
  const state = deviceState(kind)
  if (!state.canOpenSettings) return false
  if (kind === "localNetwork") return true
  return state.status === "denied"
}

function deviceRequestButtonLabel(kind: DevicePermissionKind): string {
  if (kind === "notifications") return t("settings.enableBrowserNotifications")
  if (deviceState(kind).status === "error") return t("welcome.retry")
  if (kind === "screenCapture") return t("welcome.openSettings")
  return t("welcome.permissions.localNetwork.request")
}

function accept(value: OnboardingPermissionsState, requestedRevision: number): void {
  // Local network attempts and AUV grants belong to the host; daemon events never carry them.
  if (value.localNetwork !== undefined) permissions.value.localNetwork = value.localNetwork
  if (value.auv !== undefined) permissions.value.auv = value.auv
  if (revision !== requestedRevision) return
  permissions.value = { ...permissions.value, ...value }
  if (value.linuxDesktopBackend !== undefined) {
    backend.value = value.linuxDesktopBackend
    permissionSteps.value = systemPermissions(onboardingPermissions(client.platform, backend.value, permissionSteps.value.some(kind => kind !== "localNetwork")))
  }
}

async function checkDeviceKind(kind: DevicePermissionKind): Promise<DevicePermissionState> {
  if (ownsDeviceKind(kind)) return devicePermissions!.check(kind)
  if (kind === "notifications" && client.settings.getNotificationPermission) {
    const permission = await client.settings.getNotificationPermission()
    return devicePermissionFromNotification(permission, client.platform === "darwin")
  }
  return { status: "unsupported" }
}

async function refreshDevicePermissions(kinds: readonly DevicePermissionKind[] = deviceKinds.value): Promise<void> {
  if (!kinds.length || deviceRefreshing.value) return
  deviceRefreshing.value = true
  try {
    await Promise.all(kinds.map(async kind => {
      if (devicePending.value[kind]) return
      const requestedRevision = deviceRevisions.get(kind) ?? 0
      try {
        const next = await checkDeviceKind(kind)
        if ((deviceRevisions.get(kind) ?? 0) === requestedRevision) {
          deviceStates.value = { ...deviceStates.value, [kind]: next }
        }
      } catch (reason) {
        if ((deviceRevisions.get(kind) ?? 0) === requestedRevision) {
          deviceStates.value = { ...deviceStates.value, [kind]: { status: "error", error: message(reason) } }
        }
      }
    }))
  } finally {
    deviceRefreshing.value = false
  }
}

async function refresh(): Promise<void> {
  if (!available.value || busy.value) return
  const hasDesktopRefresh = Boolean(onboarding || windowsServiceAvailable)
  if (hasDesktopRefresh) refreshing.value = true
  error.value = undefined
  const requestedRevision = revision
  try {
    let onboardingPermissionsTask: Promise<void> | undefined
    if (onboarding) {
      const state = await onboarding.get()
      if (revision === requestedRevision) {
        permissionSteps.value = systemPermissions(state.permissionSteps)
        windowsServiceEnabled.value = state.permissionSteps.includes("windowsDesktopService")
        backend.value = state.linuxDesktopBackend
      }
      if (permissionSteps.value.length) {
        onboardingPermissionsTask = onboarding.permissions().then(value => accept(value, requestedRevision))
      }
    } else if (windowsServiceAvailable) {
      const state = await client.settings.get()
      if (revision === requestedRevision) windowsServiceEnabled.value = state.enabled || state.status === "running"
    }
    await Promise.all([onboardingPermissionsTask, refreshDevicePermissions()])
  } catch (reason) { error.value = message(reason) }
  finally { refreshing.value = false }
}

function refreshAll(): void {
  windowsService.value?.refresh()
  void refresh()
}

async function requestPermission(kind: SystemPermission): Promise<void> {
  if (!onboarding || !canRequest(kind)) return
  pending.value = true
  error.value = undefined
  const requestedRevision = ++revision
  try { accept(await onboarding.requestPermission(kind), requestedRevision) }
  catch (reason) { error.value = message(reason) }
  finally { pending.value = false }
}

async function openLocalNetworkSettings(): Promise<void> {
  if (!onboarding || busy.value) return
  pending.value = true
  error.value = undefined
  try { await onboarding.openLocalNetworkSettings() }
  catch (reason) { error.value = message(reason) }
  finally { pending.value = false }
}

async function requestDevicePermission(kind: DevicePermissionKind): Promise<void> {
  if (!canRequestDevice(kind)) return
  const requestedRevision = (deviceRevisions.get(kind) ?? 0) + 1
  deviceRevisions.set(kind, requestedRevision)
  devicePending.value = { ...devicePending.value, [kind]: true }
  error.value = undefined
  try {
    let next: DevicePermissionState
    if (ownsDeviceKind(kind)) {
      next = await devicePermissions!.request(kind)
    } else if (kind === "notifications" && client.settings.requestNotificationPermission) {
      const permission = await client.settings.requestNotificationPermission()
      next = devicePermissionFromNotification(permission, client.platform === "darwin")
    } else {
      next = { status: "unsupported" }
    }
    if ((deviceRevisions.get(kind) ?? 0) === requestedRevision) {
      deviceStates.value = { ...deviceStates.value, [kind]: next }
    }
  } catch (reason) {
    if ((deviceRevisions.get(kind) ?? 0) === requestedRevision) {
      deviceStates.value = { ...deviceStates.value, [kind]: { status: "error", error: message(reason) } }
    }
  } finally {
    devicePending.value = { ...devicePending.value, [kind]: false }
  }
}

async function openDevicePermissionSettings(kind: DevicePermissionKind): Promise<void> {
  if (!canOpenDeviceSettings(kind)) return
  const requestedRevision = (deviceRevisions.get(kind) ?? 0) + 1
  deviceRevisions.set(kind, requestedRevision)
  devicePending.value = { ...devicePending.value, [kind]: true }
  error.value = undefined
  try {
    if (ownsDeviceKind(kind) && devicePermissions?.openSettings) {
      await devicePermissions.openSettings(kind)
    } else if (kind === "notifications" && client.platform === "darwin" && client.settings.requestNotificationPermission) {
      const permission = await client.settings.requestNotificationPermission()
      if ((deviceRevisions.get(kind) ?? 0) === requestedRevision) {
        deviceStates.value = { ...deviceStates.value, [kind]: devicePermissionFromNotification(permission, true) }
      }
    }
  } catch (reason) {
    if ((deviceRevisions.get(kind) ?? 0) === requestedRevision) {
      deviceStates.value = {
        ...deviceStates.value,
        [kind]: { ...deviceState(kind), error: message(reason) },
      }
    }
  } finally {
    devicePending.value = { ...devicePending.value, [kind]: false }
  }
}

function restartApplication(): void {
  void client.application?.restart().catch(reason => { error.value = message(reason) })
}

const unsubscribe = onboarding || windowsServiceAvailable ? client.settings.onChanged(state => {
  if (state.linuxDesktopBackend !== undefined) backend.value = state.linuxDesktopBackend
  const nextPermissions = onboardingPermissions(client.platform, backend.value, state.enabled || state.status === "running")
  const nextSteps = systemPermissions(nextPermissions)
  const nextWindowsService = nextPermissions.includes("windowsDesktopService")
  const stepsChanged = nextSteps.length !== permissionSteps.value.length || nextSteps.some((kind, index) => kind !== permissionSteps.value[index])
  // Missing permission data in a lifecycle event is not a new access decision.
  if (stepsChanged || nextWindowsService !== windowsServiceEnabled.value || state.linuxDesktopBackend !== undefined || DESKTOP_ONBOARDING_PERMISSIONS.some(kind => state[`${kind}Permission`])) ++revision
  for (const kind of DESKTOP_ONBOARDING_PERMISSIONS) {
    const value = state[`${kind}Permission`]
    if (value !== undefined) permissions.value[`${kind}Permission`] = value
  }
  permissionSteps.value = nextSteps
  windowsServiceEnabled.value = nextWindowsService
}) : undefined

watch(deviceKinds, kinds => {
  if (refreshing.value) return
  const missing = kinds.filter(kind => !deviceStates.value[kind])
  if (missing.length) void refreshDevicePermissions(missing)
})

useEventListener(window, "focus", () => { void refresh() })
onMounted(() => { void refresh() })
onBeforeUnmount(() => { unsubscribe?.() })
</script>

<template>
  <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
    <h1 class="ui-page-title m-0">{{ t("permissionsSettings.title") }}</h1>
    <div class="flex flex-wrap gap-2">
      <UiButton v-if="canRestart" type="button" :disabled="busy" @click="restartApplication">
        <RotateCcw :size="14" aria-hidden="true" />{{ t("common.restartDeskFleet") }}
      </UiButton>
      <UiButton v-if="available" type="button" :disabled="busy" @click="refreshAll">
        <RefreshCw :size="14" :class="(refreshing || deviceRefreshing) && 'animate-spin'" aria-hidden="true" />
        {{ t(refreshing || deviceRefreshing ? "permissionsSettings.refreshing" : "permissionsSettings.refresh") }}
      </UiButton>
    </div>
  </div>
  <p class="m-0 mb-6 text-sm leading-relaxed text-ui-text-muted">{{ t(client.mobile ? "permissionsSettings.mobileDescription" : "permissionsSettings.description") }}</p>
  <p v-if="!available" class="ui-card m-0 p-4 text-sm text-ui-text-muted">{{ t("permissionsSettings.unavailable") }}</p>
  <template v-if="available">
    <p v-if="(refreshing || deviceRefreshing) && !hasAnyPermission" role="status" class="m-0 text-sm text-ui-text-muted">{{ t("permissionsSettings.refreshing") }}</p>
    <p v-else-if="!hasAnyPermission && !error" class="ui-card m-0 p-4 text-sm text-ui-text-muted">{{ t("permissionsSettings.noPermissions") }}</p>
    <p v-if="error" role="alert" class="m-0 mb-4 break-words text-sm text-ui-danger">{{ error }}</p>
    <div v-if="permissionSteps.length || deviceKinds.length" class="flex flex-col gap-4">
      <section v-for="kind in permissionSteps" :key="kind" :data-permission="kind" :aria-labelledby="`permission-${kind}`" class="ui-card p-4">
        <div class="flex items-center gap-2">
          <component :is="icons[kind]" :size="17" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <h2 :id="`permission-${kind}`" class="m-0 text-sm font-medium">{{ label(kind) }}</h2>
        </div>
        <AuvPermissionControls
          v-if="kind === 'auv'"
          :state="permissions.auv"
          :pending="pending"
          :refreshing="refreshing"
          :disabled="busy"
          @request="requestPermission('auv')"
          @refresh="refresh"
        />
        <template v-else>
          <p class="m-0 mt-2 text-[13px] leading-relaxed text-ui-text-muted">{{ t(`${details(kind)}.description`) }}</p>
          <p class="m-0 mt-3 text-xs leading-relaxed" :class="sharedScreens(kind) ? 'font-medium text-ui-text' : 'text-ui-text-muted'">{{ t(`${details(kind)}.${wayland ? 'instructions' : 'path'}`) }}</p>
          <p v-if="sharedScreens(kind)" class="m-0 mt-2 text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.wayland.screenCapture.selection") }}</p>
          <p v-if="kind === 'localNetwork'" class="m-0 mt-2 text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.permissions.localNetwork.instructions") }}</p>
          <p v-else class="m-0 mt-2 text-xs leading-relaxed text-ui-text-muted">{{ t(wayland ? "permissionsSettings.waylandShared" : "permissionsSettings.restart") }}</p>
          <div class="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p role="status" class="m-0 text-[13px]" :class="granted(kind) ? 'text-ui-success' : 'text-ui-text-muted'">
              {{ t(kind === 'localNetwork' ? `welcome.permissions.localNetwork.status.${permissions.localNetwork ?? 'not-requested'}` : wayland && requesting(kind) ? 'welcome.wayland.requesting' : `welcome.permissionStatus.${desktopPermission(kind)?.status ?? 'checking'}`) }}
            </p>
            <div class="flex flex-wrap gap-2">
              <template v-if="kind === 'localNetwork'">
                <UiButton v-if="permissions.localNetwork !== 'not-required'" type="button" :disabled="busy" @click="requestPermission(kind)">{{ t("welcome.permissions.localNetwork.request") }}</UiButton>
                <UiButton type="button" :disabled="busy" @click="openLocalNetworkSettings">{{ t("welcome.permissions.localNetwork.openSettings") }}</UiButton>
              </template>
              <UiButton v-else-if="sharedScreens(kind)" type="button" :disabled="!canRequest(kind)" @click="requestPermission(kind)">{{ t(`welcome.wayland.screenCapture.${granted(kind) ? 'reselect' : 'choose'}`) }}</UiButton>
              <UiButton v-else-if="!granted(kind)" type="button" :disabled="!canRequest(kind)" @click="requestPermission(kind)">{{ t(wayland ? "welcome.wayland.retry" : "welcome.openSettings") }}</UiButton>
            </div>
          </div>
          <p v-if="sharedScreens(kind) && granted(kind)" class="m-0 mt-3 text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.wayland.screenCapture.reselectHint") }}</p>
          <p v-if="desktopPermission(kind)?.error" role="alert" class="m-0 mt-3 break-words text-[13px] text-ui-danger">{{ desktopPermission(kind)?.error }}</p>
        </template>
      </section>

      <section v-for="kind in deviceKinds" :key="`device-${kind}`" :data-permission="kind" :aria-labelledby="`permission-${kind}`" class="ui-card p-4">
        <div class="flex items-center gap-2">
          <component :is="deviceIcons[kind]" :size="17" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <h2 :id="`permission-${kind}`" class="m-0 text-sm font-medium">{{ t(`permissionsSettings.device.${kind}.title`) }}</h2>
        </div>
        <p class="m-0 mt-2 text-[13px] leading-relaxed text-ui-text-muted">{{ deviceDescription(kind) }}</p>
        <template v-if="kind === 'screenCapture' && client.platform === 'darwin'">
          <p class="m-0 mt-3 text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.permissions.screenCapture.path") }}</p>
          <p class="m-0 mt-2 text-xs leading-relaxed text-ui-text-muted">{{ t("permissionsSettings.device.screenCapture.restart") }}</p>
        </template>
        <div class="mt-4 flex flex-wrap items-center justify-between gap-3">
          <p role="status" class="m-0 text-[13px]" :class="deviceGranted(kind) ? 'text-ui-success' : 'text-ui-text-muted'">
            {{ deviceStatusText(kind) }}
          </p>
          <div class="flex flex-wrap gap-2">
            <UiButton v-if="canRequestDevice(kind)" type="button" :disabled="busy" @click="requestDevicePermission(kind)">
              {{ deviceRequestButtonLabel(kind) }}
            </UiButton>
            <UiButton v-if="canOpenDeviceSettings(kind)" type="button" :disabled="busy" @click="openDevicePermissionSettings(kind)">
              {{ t("welcome.permissions.localNetwork.openSettings") }}
            </UiButton>
          </div>
        </div>
        <p v-if="deviceState(kind).error" role="alert" class="m-0 mt-3 break-words text-[13px] text-ui-danger">{{ deviceState(kind).error }}</p>
      </section>
    </div>
  </template>
  <section v-if="hasWindowsService" data-permission="windowsDesktopService" class="ui-card mt-4">
    <WindowsDesktopServiceSettings ref="windowsService" />
  </section>
</template>
