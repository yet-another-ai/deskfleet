import { useLocalStorage } from "@vueuse/core"
import { computed, ref, type ComputedRef, type Ref } from "vue"
import type { RouteLocationRaw } from "vue-router"
import type { AccountState, CentralApi, LocalEnrollment, LocalMachineStatus, Machine, SiteSettings, Team, TeamMember } from "@deskfleet/client/central"
import { parseSessionWindowHash } from "@deskfleet/client/session-window"
import { withCentralRequestTrigger } from "@deskfleet/client/reporting-central"
import type { ReadSidebarSession } from "@deskfleet/client/remote"
import { workspaceRouteMachine } from "../services/workspace-agent-navigation.ts"
import { isCompactSettingsViewport } from "../services/navigation-motion.ts"
import { router } from "../router/index.ts"
import { captureAnalyticsContext, identifyAnalytics, trackEvent } from "../services/analytics.ts"

export { accountSessionKey, useAccountSession } from "./account-session-context.ts"

export type AccountDialog = "create-team" | "join-team" | "add-machine"
export type AccountSettingsSection = "preferences" | "appearance" | "notifications" | "team" | "plans"
export interface HeadlessMachine { name: string; originId: string; localMachineId: string; identityToken: string }

/**
 * The signed-in account, its selected Team and Machine, and the actions that change them.
 * It outlives each machine's isolated application scope, which receives it by injection.
 * User-initiated actions reject so the dialog or control that started them can show the
 * failure; background refreshes report through `notice` instead.
 */
export interface AccountSession {
  central: CentralApi
  readSidebarSession: ReadSidebarSession
  /** False until the first account status arrives, so no signed-out flash precedes it. */
  ready: Ref<boolean>
  account: Ref<AccountState>
  site: Ref<SiteSettings | undefined>
  teams: Ref<Team[]>
  teamId: Ref<string | undefined>
  team: ComputedRef<Team | undefined>
  /** The server's rollout decision for the current account and Team. Undefined while loading. */
  superAgentEnabled: ComputedRef<boolean | undefined>
  refreshSuperAgentAvailability(): Promise<void>
  members: Ref<TeamMember[]>
  machines: Ref<Machine[]>
  /** Undefined while signaling needs reconciliation; advances after a complete roster read. */
  machineRosterVersion: Ref<number | undefined>
  machineId: Ref<string | undefined>
  machine: ComputedRef<Machine | undefined>
  /** Team-wide search survives switching a result into another machine's surface. */
  searchPath: Ref<string>
  localStatus: Ref<LocalMachineStatus | undefined>
  enrollment: ComputedRef<LocalEnrollment | undefined>
  /** The central ID of this computer's active registration with the signed-in server. */
  localMachineId: ComputedRef<string | undefined>
  /** This computer can register (again) with the selected Team. */
  canEnrollLocal: ComputedRef<boolean>
  connected: Ref<boolean>
  notice: Ref<string | undefined>
  dialog: Ref<AccountDialog | undefined>
  reload(): Promise<void>
  refreshMachines(): Promise<void>
  signIn(): Promise<void>
  signOut(): Promise<void>
  /** Register an async cleanup hook that runs before credentials are cleared during online sign-out. */
  onBeforeSignOut?(listener: (context: { serverUrl?: string; userId?: string; teamId?: string }) => Promise<void> | void): () => void
  selectTeam(id: string): Promise<void>
  selectMachine(id: string): void
  /** Selects a Machine before navigating to one of its machine-local resources. */
  openMachineRoute(machineId: string, destination: RouteLocationRaw): void
  /** Consumed once by the selected Machine surface during initialization. */
  takeMachineDestination(machineId: string): RouteLocationRaw | undefined
  /** Opens a Session in its owning Machine's isolated application scope. */
  openSession(machineId: string, sessionId: string): void
  /** Consumed once by the selected Machine surface during initialization. */
  takeSessionDestination(machineId: string): string | undefined
  createTeam(name: string): Promise<void>
  joinTeam(code: string): Promise<void>
  /** Deletes the selected Team and opens another one, or onboarding when it was the last. */
  deleteTeam(): Promise<void>
  renameTeam(name: string): Promise<void>
  /** Registers this computer under the given name, or its hostname. */
  enrollLocal(name?: string): Promise<void>
  enrollHeadless(machine: HeadlessMachine): Promise<{ machine: Machine; token: string }>
  renameMachine(id: string, name: string): Promise<void>
  removeMachine(id: string): Promise<void>
  openSettings(section?: AccountSettingsSection): void
  dispose(): void
}

const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)

export function createAccountSession(central: CentralApi, initialNotice?: string, remoteWorkspaceAgent = false, workspaceMode = () => true): AccountSession {
  const hashTarget = parseSessionWindowHash(window.location.hash)
  const route = router.currentRoute.value
  const queryTarget = route.name === "session" && route.query.window === "session"
    ? { teamId: typeof route.query.teamId === "string" ? route.query.teamId : undefined, machineId: typeof route.query.machineId === "string" ? route.query.machineId : undefined }
    : undefined
  const initialTarget = hashTarget ?? queryTarget
  const automatic = withCentralRequestTrigger(central, "background")
  const user = withCentralRequestTrigger(central, "user")
  const ready = ref(false)
  const account = ref<AccountState>({ serverUrl: "", siteAdmin: false })
  const site = ref<SiteSettings>()
  const teams = ref<Team[]>([])
  const teamId = ref<string | undefined>(initialTarget?.teamId || undefined)
  const members = ref<TeamMember[]>([])
  const machines = ref<Machine[]>([])
  const machineRosterVersion = ref<number>()
  const machineId = ref<string | undefined>(initialTarget?.machineId || undefined)
  const searchPath = ref("/search")
  const localStatus = ref<LocalMachineStatus>()
  const enrollment = computed(() => localStatus.value?.registrations.find(value => value.serverUrl === account.value.serverUrl && value.teamId === teamId.value))
  const connected = ref(true)
  const notice = ref(initialNotice)
  const dialog = ref<AccountDialog>()
  const team = computed(() => teams.value.find(value => value.id === teamId.value))
  const machine = computed(() => machines.value.find(value => value.id === machineId.value))
  const localMachineId = computed(() => {
    const value = enrollment.value
    return value?.configured && !value.revoked && value.serverUrl === account.value.serverUrl ? value.machineId : undefined
  })
  const canEnrollLocal = computed(() => !!central.enrollLocal && !!localStatus.value && (!enrollment.value?.configured || enrollment.value.revoked))
  // A slower response for a Team the user has already left must not replace the current list.
  let accountRevision = 0
  let accountGeneration = 0
  let machinesRevision = 0
  let membersRevision = 0
  let machineDestination: { teamId: string; machineId: string; route: RouteLocationRaw } | undefined
  const beforeSignOutListeners = new Set<(context: { serverUrl?: string; userId?: string; teamId?: string }) => Promise<void> | void>()
  const resourceScope = () => JSON.stringify([account.value.serverUrl, account.value.user?.id, teamId.value])
  // An account may have several machine surfaces, each with its own pins.
  // Share the read for one dispatch, never a response from a prior hint.
  const sidebarReads = new Map<string, ReturnType<ReadSidebarSession>>()
  const readSidebarSession: ReadSidebarSession = (team, machine, id) => {
    const key = JSON.stringify([resourceScope(), team, machine, id])
    const active = sidebarReads.get(key)
    if (active) return active
    const read = automatic.sessions(team, machine, id)
    sidebarReads.set(key, read)
    queueMicrotask(() => sidebarReads.delete(key))
    return read
  }
  const recentMachines = remoteWorkspaceAgent
    ? useLocalStorage<Record<string, string>>("deskfleet.workspace-agent.recent-machines", {}, { writeDefaults: false })
    : undefined
  function rememberMachine(id: string): void {
    if (recentMachines && workspaceMode()) recentMachines.value[resourceScope()] = id
  }
  const availability = ref<{ scope: string; enabled?: boolean }>()
  let availabilityRevision = 0
  const superAgentEnabled = computed(() => {
    if (!account.value.user || !team.value) return false
    return availability.value?.scope === resourceScope() ? availability.value.enabled : undefined
  })
  async function refreshSuperAgentAvailability(): Promise<void> {
    const revision = ++availabilityRevision
    const selected = team.value
    const scope = resourceScope()
    if (!selected || !account.value.user) { availability.value = undefined; return }
    if (availability.value?.scope !== scope) availability.value = { scope }
    let enabled = false
    try { enabled = (await automatic.superAgentAvailability(selected.id)).enabled === true }
    catch { /* Unavailable gates are closed. The next account refresh retries discovery. */ }
    if (revision === availabilityRevision && scope === resourceScope()) availability.value = { scope, enabled }
  }

  async function background(work: () => Promise<void>): Promise<void> {
    try { await work(); notice.value = undefined } catch (reason) { notice.value = message(reason) }
  }
  async function loadEnrollment(api = automatic): Promise<void> {
    const revision = accountRevision
    const status = await api.localEnrollment?.().catch(() => undefined)
    if (revision === accountRevision) localStatus.value = status
  }
  async function loadMembers(api = automatic): Promise<void> {
    const revision = ++membersRevision
    const selected = teamId.value
    const list = selected ? await api.members(selected) : []
    if (revision === membersRevision) members.value = list
  }
  async function loadMachines(preferred?: string, api = automatic): Promise<void> {
    const revision = ++machinesRevision
    const selected = teamId.value
    const list = selected ? await api.machines(selected) : []
    if (revision !== machinesRevision) return
    machines.value = list
    machineRosterVersion.value = revision
    // A native cold start can load its roster while the initial lazy route is still resolving.
    const preferProjects = remoteWorkspaceAgent && workspaceMode()
    const currentRoute = preferProjects && !router.currentRoute.value.name && window.location.hash.startsWith("#/")
      ? router.resolve(window.location.hash.slice(1)) : router.currentRoute.value
    const scopedOwner = preferProjects && !machineId.value && (!currentRoute.query.team || currentRoute.query.team === selected)
      ? workspaceRouteMachine(currentRoute) : undefined
    const candidates = [preferred, machineId.value, scopedOwner, preferProjects ? recentMachines?.value[resourceScope()] : undefined, localMachineId.value]
    const compatible = preferProjects ? list.filter(value => value.capabilities?.superAgent === true) : []
    // More than one compatible computer needs a choice the first time. A selected
    // computer stays selected even if it goes offline or temporarily loses its capability.
    const available = compatible.length ? compatible[0] : (list.find(value => value.online) ?? list[0])
    machineId.value = candidates.find(id => list.some(value => value.id === id))
      ?? (compatible.length > 1 ? undefined : available?.id)
    if (machineDestination?.machineId !== machineId.value) machineDestination = undefined
  }
  function refreshMachines(): Promise<void> {
    return background(async () => { await loadEnrollment(); await loadMachines() })
  }
  function clearAccountResources(): void {
    ++machinesRevision
    ++membersRevision
    machineRosterVersion.value = undefined
    teams.value = []; teamId.value = undefined; machines.value = []; machineId.value = undefined
    members.value = []; localStatus.value = undefined
    dialog.value = undefined
    machineDestination = undefined
    searchPath.value = "/search"
    void refreshSuperAgentAvailability()
  }
  async function reload(api = automatic): Promise<void> {
    const revision = ++accountRevision
    const status = await api.status()
    if (revision !== accountRevision) return
    const previous = account.value
    account.value = status
    if (!status.user || (previous.user && (status.user.id !== previous.user.id || status.serverUrl !== previous.serverUrl))) {
      clearAccountResources()
    }
    // Keep the last public site visible while loading this revision.
    const loadSite = api.site().then(value => { if (revision === accountRevision) site.value = value })
    if (!status.user) {
      await loadSite
      return
    }
    const [list] = await Promise.all([api.teams(), loadEnrollment(api), loadSite])
    if (revision !== accountRevision) return
    teams.value = list
    if (!list.some(value => value.id === teamId.value)) {
      searchPath.value = "/search"
      const registrations = localStatus.value?.registrations.filter(value => value.serverUrl === account.value.serverUrl) ?? []
      const enrolledTeam = (registrations.find(value => !value.revoked) ?? registrations[0])?.teamId
      teamId.value = (list.find(value => value.id === enrolledTeam) ?? list[0])?.id
      machineId.value = undefined
      members.value = []
      machineDestination = undefined
    }
    void refreshSuperAgentAvailability()
    await Promise.all([loadMachines(undefined, api), loadMembers(api)])
  }
  async function selectTeam(id: string): Promise<void> {
    machineDestination = undefined
    if (id === teamId.value) return
    searchPath.value = "/search"
    teamId.value = id
    machineId.value = undefined
    machines.value = []
    members.value = []
    void refreshSuperAgentAvailability()
    await background(async () => { await Promise.all([loadMachines(undefined, user), loadMembers(user)]) })
  }
  function openMachineRoute(targetMachineId: string, route: RouteLocationRaw): void {
    const selectedTeam = teamId.value
    if (!selectedTeam || !machines.value.some(value => value.id === targetMachineId && value.teamId === selectedTeam)) return
    rememberMachine(targetMachineId)
    if (targetMachineId === machineId.value) {
      // A second click can arrive while the newly selected surface is still mounting.
      if (machineDestination) machineDestination = { teamId: selectedTeam, machineId: targetMachineId, route }
      void router.push(route)
      return
    }
    machineDestination = { teamId: selectedTeam, machineId: targetMachineId, route }
    machineId.value = targetMachineId
  }
  function takeMachineDestination(targetMachineId: string): RouteLocationRaw | undefined {
    if (!machineDestination || targetMachineId !== machineId.value) return
    const destination = machineDestination
    machineDestination = undefined
    if (destination.teamId === teamId.value && destination.machineId === targetMachineId) return destination.route
  }
  function openSession(targetMachineId: string, sessionId: string): void {
    openMachineRoute(targetMachineId, { name: "session", params: { sessionId } })
  }
  function takeSessionDestination(targetMachineId: string): string | undefined {
    const destination = takeMachineDestination(targetMachineId)
    if (typeof destination !== "object" || !("name" in destination) || destination.name !== "session") return
    const sessionId = destination.params?.sessionId
    return typeof sessionId === "string" ? sessionId : undefined
  }
  async function enrollLocal(name?: string): Promise<void> {
    if (!user.enrollLocal || !teamId.value) throw new Error("This computer cannot be connected from this client")
    const track = captureAnalyticsContext()
    const selected = teamId.value, scope = resourceScope()
    const enrolled = await user.enrollLocal(selected, name)
    track("machine_enrolled", { kind: "local" })
    if (resourceScope() !== scope) return
    await loadEnrollment(user)
    if (resourceScope() !== scope) return
    await loadMachines(enrolled.machineId, user)
  }
  async function enrollHeadless(value: HeadlessMachine): Promise<{ machine: Machine; token: string }> {
    if (!teamId.value) throw new Error("Select a team first")
    const track = captureAnalyticsContext()
    const selected = teamId.value, scope = resourceScope()
    const result = await user.enrollHeadless(selected, value)
    track("machine_enrolled", { kind: "headless" })
    if (resourceScope() === scope) await background(() => loadMachines(undefined, user))
    return result
  }
  // The open machine's own catalog follows through the server's change notification.
  async function renameMachine(id: string, name: string): Promise<void> {
    const selected = teamId.value!, scope = resourceScope()
    const renamed = await user.renameMachine(selected, id, name)
    if (resourceScope() !== scope) return
    machines.value = machines.value.map(value => value.id === id && value.teamId === selected ? { ...value, name: renamed.name } : value)
  }
  async function removeMachine(id: string): Promise<void> {
    const selected = teamId.value!, scope = resourceScope()
    await user.removeMachine(selected, id)
    if (resourceScope() !== scope) return
    if (machineId.value === id) machineId.value = undefined
    await Promise.all([loadEnrollment(user), loadMachines(undefined, user)])
  }
  function openSettings(section?: AccountSettingsSection): void {
    if (!section) {
      void router.push({ name: isCompactSettingsViewport() ? "settings" : "settings-preferences" })
      return
    }
    const name = section === "team" ? "team-settings" : section === "plans" ? "team-settings-plans" : `settings-${section}`
    void router.push({ name })
  }

  const unsubscribe = central.onEvent(event => {
    if (event.type === "accountChanged") {
      ++accountGeneration
      void background(reload)
    } else if (event.type === "connection") {
      // A response started before this connection change cannot repair missed presence.
      ++machinesRevision
      machineRosterVersion.value = undefined
      connected.value = event.connected
      if (event.connected) void background(reload)
    } else if (event.type === "machinesChanged" && event.teamId === teamId.value) void refreshMachines()
    else if (event.type === "presence" && event.teamId === teamId.value) {
      const target = machines.value.find(value => value.id === event.machineId)
      if (target) target.online = event.online
    }
  })
  void background(reload).finally(() => { ready.value = true; if (initialNotice) notice.value = initialNotice })

  return {
    central, ready, account, site, teams, teamId, team, members, machines, machineRosterVersion, machineId, machine, searchPath, localStatus, enrollment, localMachineId, canEnrollLocal,
    connected, notice, dialog, reload, superAgentEnabled, refreshSuperAgentAvailability,
    refreshMachines, readSidebarSession,
    async signIn() { await user.login(); await reload(user) },
    async signOut() {
      machineDestination = undefined
      const ctx = { serverUrl: account.value.serverUrl, userId: account.value.user?.id, teamId: teamId.value }
      const generation = accountGeneration
      const sameAccount = () => account.value.serverUrl === ctx.serverUrl && account.value.user?.id === ctx.userId
      await Promise.allSettled([...beforeSignOutListeners].map(listener => Promise.resolve(listener(ctx))))
      if (accountGeneration !== generation || !sameAccount()) return
      await user.logout()
      if (!sameAccount()) return
      account.value = { serverUrl: account.value.serverUrl, siteAdmin: false }
      clearAccountResources()
      await reload(user)
    },
    onBeforeSignOut(listener) {
      beforeSignOutListeners.add(listener)
      return () => { beforeSignOutListeners.delete(listener) }
    },
    selectTeam,
    selectMachine(id) {
      machineDestination = undefined
      if (machines.value.some(value => value.id === id)) {
        rememberMachine(id)
        machineId.value = id
      }
    },
    openMachineRoute, takeMachineDestination, openSession, takeSessionDestination,
    async createTeam(name) {
      const actor = account.value.user
      const created = await user.createTeam(name)
      const current = account.value.user
      if (!actor || current?.id !== actor.id) return
      teams.value = [...teams.value, created]
      identifyAnalytics(actor.id, { id: created.id, role: created.role }, current.email ?? undefined)
      trackEvent("team_created", {})
      await selectTeam(created.id)
    },
    async joinTeam(code) {
      const scope = resourceScope()
      const track = captureAnalyticsContext()
      track("team_joined", { outcome: "attempt" })
      let joined: Team
      try {
        joined = await user.acceptInvite(code)
        track("team_joined", { outcome: "success" })
      } catch (reason) {
        track("team_joined", { outcome: "failure" })
        throw reason
      }
      if (resourceScope() !== scope) return
      const list = await user.teams()
      if (resourceScope() !== scope) return
      teams.value = list
      await selectTeam(joined.id)
    },
    async deleteTeam() {
      const selected = teamId.value
      const actor = account.value.user
      if (!selected) return
      await user.deleteTeam(selected)
      if (!actor || account.value.user?.id !== actor.id) return
      teams.value = teams.value.filter(value => value.id !== selected)
      if (teamId.value !== selected) return
      searchPath.value = "/search"
      machineDestination = undefined
      const next = teams.value[0]
      teamId.value = next?.id
      machineId.value = undefined
      machines.value = []
      members.value = []
      void refreshSuperAgentAvailability()
      if (!next) {
        ++machinesRevision
        machineRosterVersion.value = undefined
        ++membersRevision
        void router.push({ name: "new-session" })
        return
      }
      await background(async () => { await Promise.all([loadMachines(undefined, user), loadMembers(user)]) })
    },
    async renameTeam(name) {
      if (!teamId.value) return
      const renamed = await user.renameTeam(teamId.value, name)
      teams.value = teams.value.map(value => value.id === renamed.id ? { ...value, name: renamed.name } : value)
    },
    enrollLocal, enrollHeadless, renameMachine, removeMachine, openSettings,
    dispose() {
      ++accountGeneration; ++accountRevision; ++machinesRevision; ++membersRevision; ++availabilityRevision
      unsubscribe()
    },
  }
}
