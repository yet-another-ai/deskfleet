<script setup lang="ts">
import { useWorkspaceAgentMode, withMachineRoute } from "./services/workspace-agent-navigation.ts"
import UiButton from "./components/common/UiButton.vue"
import UiScrollArea from "./components/common/UiScrollArea.vue"
import { computed, defineAsyncComponent, onBeforeUnmount, provide, ref, useTemplateRef, watch } from "vue"
import { useEventListener, useMediaQuery, useStorage, useTitle } from "@vueuse/core"
import { useI18n } from "vue-i18n"
import { RouterView } from "vue-router"
import { Monitor, Orbit } from "@lucide/vue"
import type { HostApi } from "@deskfleet/client/desktop-api"
import type { IncomingShare } from "@deskfleet/client/incoming-share"
import type { OnboardingState } from "@deskfleet/client/onboarding"
import { getBrowserNotificationPermission } from "@deskfleet/client/browser-notifications"
import AddMachineDialog from "./components/account/AddMachineDialog.vue"
import BrowserNotificationOnboarding from "./components/account/BrowserNotificationOnboarding.vue"
import MachineOnboarding from "./components/account/MachineOnboarding.vue"
import WelcomePage from "./components/account/WelcomePage.vue"
import AppContextMenu from "./components/common/AppContextMenu.vue"
import BrandLogo from "./components/common/BrandLogo.vue"
import SeasonalAppIconPrompt from "./components/common/SeasonalAppIconPrompt.vue"
import TeamAccessDialog from "./components/account/TeamAccessDialog.vue"
import TeamOnboarding from "./components/account/TeamOnboarding.vue"
import ShareTargetDialog from "./components/share/ShareTargetDialog.vue"
import ShellStatusStrip from "./components/chrome/ShellStatusStrip.vue"
import AccountFooter from "./components/sidebar/AccountFooter.vue"
import SidebarLink from "./components/sidebar/SidebarLink.vue"
import { router } from "./router/index.ts"
import { accountSessionKey, createAccountSession } from "./composables/useAccountSession.ts"
import { useBrowserNotifications } from "./composables/useBrowserNotifications.ts"
import { useAccountAnalytics } from "./composables/useAccountAnalytics.ts"
import { useErrorReportingUser } from "./composables/useErrorReportingUser.ts"
import { trackEvent, useFeatureGate } from "./services/analytics.ts"
import { billingReturn } from "./services/billing-events.ts"
import { createMachineRuntimes, machineRuntimesKey } from "./composables/useMachineRuntimes.ts"
import { workspaceAgentSummaryKey } from "./composables/useWorkspaceAgentSummary.ts"
import {
  clearFollowUpCacheForAccount, flushPendingRevocationsForAccount,
  listAuthorizedFollowUpScopes, listPendingRevocationsForAccount,
  revokeAllScopesForInstallation,
} from "./services/workspace-agent-follow-up.ts"
import { createFollowUpMachineResolver } from "./services/workspace-agent-follow-up-resolver.ts"
import { useAppearanceStore } from "./stores/appearance.ts"
import { machineBatteriesKey, useMachineBatteriesStore } from "./stores/machine-batteries.ts"
import { useOutlineAudioStore } from "./stores/outline-audio.ts"
import { promptSnippetsStoreKey, usePromptSnippetsStore } from "./stores/prompt-snippets.ts"
import { platformClientKey } from "./composables/usePlatformClient.ts"
import { incomingShareApiKey, useOptionalPluginService } from "./sdk/index.ts"

const loadMachineSurface = () => import("./components/account/MachineSurface.vue")
const MachineSurface = defineAsyncComponent(loadMachineSurface)
const WorkspaceAgentSetupView = defineAsyncComponent(() => import("./views/WorkspaceAgentSetupView.vue"))
// Overlap the workspace bundle with the account status request.
void loadMachineSurface()

const props = defineProps<{ host: HostApi }>()
const compact = useMediaQuery("(width < 768px)")
const sidebarNoticeTarget = useTemplateRef<HTMLElement>("sidebarNoticeTarget")
const mobileNoticeTarget = useTemplateRef<HTMLElement>("mobileNoticeTarget")
const pushNotificationsEnabled = useFeatureGate("mobile_push_notifications")
const notificationsEnabled = computed(() => !props.host.mobile || pushNotificationsEnabled.value)
if (props.host.platform === "web") {
  useBrowserNotifications(props.host, target => {
    pendingNotificationTarget = target
    void navigateToNotificationSession()
  })
}
const browserNotificationOnboardingComplete = props.host.platform === "web"
  ? useStorage("deskfleet.notifications-onboarding-complete", false, undefined, { writeDefaults: false })
  : ref(true)
const browserNotificationPermission = ref(
  props.host.platform === "web" && !props.host.mobile && !props.host.settings.getNotificationPermission
    ? getBrowserNotificationPermission()
    : undefined,
)
async function refreshNotificationPermission(): Promise<void> {
  if (props.host.platform !== "web" || !notificationsEnabled.value) {
    browserNotificationPermission.value = undefined
    return
  }
  try {
    browserNotificationPermission.value = props.host.settings.getNotificationPermission
      ? await props.host.settings.getNotificationPermission()
      : getBrowserNotificationPermission()
  } catch {
    browserNotificationPermission.value = "unsupported"
  }
}
watch(notificationsEnabled, () => { void refreshNotificationPermission() }, { immediate: true })
const browserNotificationPrompt = computed(() =>
  !browserNotificationOnboardingComplete.value && browserNotificationPermission.value === "default",
)
const { t } = useI18n()
const workspaceMode = useWorkspaceAgentMode()
const session = createAccountSession(props.host.central!, props.host.initialError, props.host.remoteWorkspaceAgent, () => workspaceMode.value)
useErrorReportingUser(() => session.account.value.user)
provide(platformClientKey, props.host)
provide(accountSessionKey, session)
const batteries = useMachineBatteriesStore()
batteries.attachAccount(session)
provide(machineBatteriesKey, batteries)
const promptSnippets = usePromptSnippetsStore()
promptSnippets.attachAccount(session)
provide(promptSnippetsStoreKey, promptSnippets)
const runtimes = createMachineRuntimes(props.host, session, useAppearanceStore(), useOutlineAudioStore(), batteries, promptSnippets)
provide(machineRuntimesKey, runtimes)
if (runtimes.workspaceAgentSummary) provide(workspaceAgentSummaryKey, runtimes.workspaceAgentSummary)
const stopBeforeSignOut = session.onBeforeSignOut?.(async ({ serverUrl, userId }) => {
  // ONLY revoke machines where THIS installation actually holds an enabled grant or an unconfirmed
  // pending revocation. A classic device that never enabled SA must send ZERO disable requests
  // and must never create bogus pending revocations on sign-out!
  const knownScopes = listAuthorizedFollowUpScopes(serverUrl, userId)
  if (knownScopes.length) {
    const resolveApi = createFollowUpMachineResolver({ host: props.host, session, runtimes })
    await revokeAllScopesForInstallation({
      serverUrl,
      userId,
      resolveApi,
      info: { platform: props.host.platform, deviceLabel: props.host.platform },
    })
  }
  // Clears ONLY non-authoritative account UI cache; durable pending revocations survive until confirmed!
  clearFollowUpCacheForAccount(serverUrl, userId)
})
function flushAccountPendingRevocations(): void {
  const userId = session.account.value.user?.id
  const serverUrl = session.account.value.serverUrl
  if (!session.connected.value || !userId) return
  if (!listPendingRevocationsForAccount(serverUrl, userId).length) return
  const resolveApi = createFollowUpMachineResolver({ host: props.host, session, runtimes })
  void flushPendingRevocationsForAccount({ serverUrl, userId, resolveApi }).catch(() => {})
}
watch(() => [session.connected.value, session.account.value.user?.id, session.teamId.value, session.machineRosterVersion.value] as const, () => {
  flushAccountPendingRevocations()
}, { immediate: true })
const stopPresenceFlush = session.central.onEvent(event => {
  if (event.type === "presence" && event.online) flushAccountPendingRevocations()
})
onBeforeUnmount(() => { stopBeforeSignOut?.(); stopPresenceFlush() })
useAccountAnalytics(session)
const { ready, account, site, teams, team, machine, dialog } = session
let localAgentRunning: boolean | undefined
const stopLocalAgentUpdates = props.host.platform !== "web" ? props.host.settings.onChanged(state => {
  // Read enrollment after startup/shutdown settles; stopping can still accept IPC.
  if (state.status === "starting" || state.status === "stopping") return
  const running = state.status === "running"
  if (running === localAgentRunning) return
  localAgentRunning = running
  if (account.value.user) void session.refreshMachines()
}) : undefined
onBeforeUnmount(() => { stopLocalAgentUpdates?.() })
async function openTargetSession(target: { teamId: string; machineId: string; sessionId: string }): Promise<void> {
  if (!teams.value.some(value => value.id === target.teamId)) return
  if (session.teamId.value !== target.teamId) {
    await session.selectTeam(target.teamId)
  }
  await router.push(withMachineRoute({ name: "session", params: { sessionId: target.sessionId } }, target.machineId, target.teamId))
}
let pendingNotificationTarget: { teamId: string; machineId: string; sessionId: string } | undefined
async function navigateToNotificationSession(): Promise<void> {
  if (!pendingNotificationTarget || !notificationsEnabled.value || !ready.value || !account.value.user) return
  const target = pendingNotificationTarget
  pendingNotificationTarget = undefined
  await openTargetSession(target)
}
if (props.host.onOpenNotificationSession) {
  const stopNotificationNavigation = props.host.onOpenNotificationSession(target => {
    pendingNotificationTarget = target
    void navigateToNotificationSession()
  })
  onBeforeUnmount(stopNotificationNavigation)
  watch([ready, account, teams, notificationsEnabled], () => { void navigateToNotificationSession() }, { immediate: true })
}
const machineScopeKey = computed(() => JSON.stringify([account.value.serverUrl, account.value.user?.id, session.teamId.value, machine.value?.id]))
const route = router.currentRoute
const returnParams = new URLSearchParams(location.search)
let billingReturnPending = props.host.platform === "web" && returnParams.get("settings") === "plans"
let billingReturnTeam: string | undefined
function finishBillingReturn(machineId?: string): void {
  if (!billingReturnTeam || team.value?.id !== billingReturnTeam || (machine.value && machine.value.id !== machineId)) return
  billingReturnTeam = undefined
  const source = billingReturn(returnParams.get("billing_return"))
  if (source && returnParams.get("team") === team.value?.id) trackEvent("billing_returned", { source })
  session.openSettings("plans")
  returnParams.delete("team"); returnParams.delete("settings")
  returnParams.delete("billing_return")
  const search = returnParams.toString()
  history.replaceState(null, "", location.pathname + (search ? `?${search}` : "") + location.hash)
}
watch([ready, account], async () => {
  if (!billingReturnPending || !ready.value || !account.value.user) return
  billingReturnPending = false
  const selected = returnParams.get("team")
  billingReturnTeam = selected && teams.value.some(value => value.id === selected) ? selected : team.value?.id
  if (billingReturnTeam) await session.selectTeam(billingReturnTeam)
  // A Machine surface initializes its own route before it signals readiness.
  if (!machine.value) finishBillingReturn()
}, { immediate: true })
useTitle(() => machine.value && ["session", "workspace-agent", "new-session", "machine-control"].includes(String(route.value.name)) ? undefined : (site.value?.siteName ?? "DeskFleet"))
useEventListener(window, "focus", () => {
  void refreshNotificationPermission()
  void session.reload().catch((reason: unknown) => { session.notice.value = reason instanceof Error ? reason.message : String(reason) })
})
onBeforeUnmount(session.dispose)
const onboarding = ref<OnboardingState | undefined>(props.host.onboarding ? undefined : { step: "complete", permissionSteps: [] })
const onboardingError = ref<string>()
async function loadOnboarding(): Promise<void> {
  onboardingError.value = undefined
  try { onboarding.value = await props.host.onboarding!.get() }
  catch (reason) { onboardingError.value = reason instanceof Error ? reason.message : String(reason) }
}
if (props.host.onboarding) void loadOnboarding()
const incomingShare = useOptionalPluginService(incomingShareApiKey)
const activeIncomingShare = ref<IncomingShare | undefined>()
let readingIncomingShare = false
let shellDisposed = false
onBeforeUnmount(() => { shellDisposed = true })
async function pullIncomingShare(): Promise<void> {
  if (!incomingShare || shellDisposed || readingIncomingShare || activeIncomingShare.value || !ready.value || !account.value.user || onboarding.value?.step !== "complete") return
  readingIncomingShare = true
  try {
    const share = await incomingShare.takePending()
    if (!share) return
    if (shellDisposed) {
      await incomingShare.discard(share.id).catch(() => {})
      return
    }
    if (!activeIncomingShare.value) activeIncomingShare.value = share
  } catch (reason) {
    console.error("Could not read incoming share", reason)
  } finally {
    readingIncomingShare = false
  }
}
if (incomingShare) {
  const stopIncomingShare = incomingShare.onPending(() => { void pullIncomingShare() })
  onBeforeUnmount(stopIncomingShare)
  watch([ready, account, onboarding], () => { void pullIncomingShare() }, { immediate: true })
}
function closeIncomingShare(): void {
  activeIncomingShare.value = undefined
  void pullIncomingShare()
}
const showShellStatusStrip = computed(() =>
  ready.value && onboarding.value?.step === "complete" && !!account.value.user && !browserNotificationPrompt.value,
)
</script>

<template>
  <AppContextMenu>
    <div class="flex h-full flex-col overflow-clip bg-ui-canvas text-ui-text">
    <div v-if="site?.announcement" class="shrink-0 border-b border-ui-border bg-ui-surface">
      <UiScrollArea class="max-h-32" fade-size="sm">
        <p role="status" class="m-0 whitespace-pre-wrap break-words px-5 py-2 text-sm">{{ site.announcement }}</p>
      </UiScrollArea>
    </div>
    <!-- Mobile shells keep notices above the content, clear of the keyboard and home indicator. -->
    <div v-if="host.mobile || (host.platform === 'web' && compact)" ref="mobileNoticeTarget" class="contents" />
    <template v-if="ready && onboarding">
      <BrowserNotificationOnboarding v-if="browserNotificationPrompt" :site-name="site?.siteName ?? 'DeskFleet'" :show-demo="!account.user" @complete="browserNotificationOnboardingComplete = true" />
      <WelcomePage v-else-if="onboarding.step !== 'complete' || !account.user" :host="host" :state="onboarding" @change="onboarding = $event" />
      <!-- Only the selected route mounts here; opened machines retain their stores and peers. -->
      <MachineSurface v-else-if="machine" :key="machineScopeKey" :session="session" :machine="machine" @ready="finishBillingReturn">
        <template #sidebarNotices><div ref="sidebarNoticeTarget" class="contents" /></template>
      </MachineSurface>
      <RouterView v-else-if="route.meta.fullWindow" />
      <div v-else class="flex min-h-0 flex-1 flex-col md:flex-row md:overflow-clip" :class="route.name === 'super-agent' ? 'overflow-clip' : 'overflow-y-auto'">
        <aside class="flex w-full shrink-0 flex-col border-b border-ui-border bg-ui-sidebar pt-2 md:w-65 md:border-b-0 md:border-r md:pt-0">
          <div class="app-drag hidden h-12 shrink-0 md:block" />
          <nav v-if="session.superAgentEnabled.value" :aria-label="t('nav.label')" class="flex gap-1 px-2 pb-2 md:flex-col">
            <SidebarLink to="/" :icon="Monitor" :label="t('team.machines')" />
            <SidebarLink :to="{ name: 'super-agent' }" :icon="Orbit" :label="t('superAgent.title')" />
          </nav>
          <div class="hidden md:block md:flex-1" />
          <div :class="route.name === 'super-agent' ? 'hidden md:contents' : 'contents'">
            <div v-if="!compact" ref="sidebarNoticeTarget" class="contents" />
            <AccountFooter />
          </div>
        </aside>
        <main class="flex min-w-0 flex-1 flex-col" :class="route.name === 'super-agent' ? 'min-h-0' : 'py-6 md:py-0'">
          <RouterView v-if="route.name === 'super-agent'" />
          <template v-else>
            <div class="app-drag titlebar-overlay-inset hidden h-12 shrink-0 md:block" />
            <WorkspaceAgentSetupView v-if="team && host.localChannels && workspaceMode" :key="team.id" />
            <MachineOnboarding v-else-if="team" :remote-workspace-agent="host.remoteWorkspaceAgent && workspaceMode" />
            <TeamOnboarding v-else-if="!teams.length" />
          </template>
        </main>
      </div>
    </template>
    <div v-else class="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-6">
      <BrandLogo :size="48" />
      <template v-if="onboardingError">
        <p role="alert" class="m-0 text-sm text-ui-danger">{{ onboardingError }}</p>
        <UiButton type="button" @click="loadOnboarding">{{ t("welcome.retry") }}</UiButton>
      </template>
      <p v-else role="status" class="m-0 text-sm text-ui-text-muted">{{ t("welcome.loading") }}</p>
    </div>
    <ShellStatusStrip v-if="showShellStatusStrip" :target="mobileNoticeTarget ?? sidebarNoticeTarget" />
    <TeamAccessDialog v-if="dialog === 'create-team' || dialog === 'join-team'" :mode="dialog === 'create-team' ? 'create' : 'join'" @close="dialog = undefined" />
    <AddMachineDialog v-if="dialog === 'add-machine' && team" @close="dialog = undefined" />
    <ShareTargetDialog v-if="activeIncomingShare && incomingShare" :share="activeIncomingShare" @close="closeIncomingShare" />
    <SeasonalAppIconPrompt />
    </div>
  </AppContextMenu>
</template>
