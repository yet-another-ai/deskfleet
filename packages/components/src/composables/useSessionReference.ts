import type { SessionRefTarget } from "@deskfleet/protocol/session-reference"
import { computed, inject, toValue, type MaybeRefOrGetter } from "vue"
import { useI18n } from "vue-i18n"
import { routerKey, type RouteLocationRaw } from "vue-router"
import { router as appRouter } from "../router/index.ts"
import { sessionUnreadKind, type SessionActivity } from "../services/agent-conversation.ts"
import { agentResourceContextKey } from "../services/agent-resources.ts"
import { pushMachineRoute } from "../services/workspace-agent-navigation.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { useAccountSession } from "./account-session-context.ts"
import { useMachineRuntimes } from "./useMachineRuntimes.ts"
import { useOpenInNewWindow } from "./useOpenInNewWindow.ts"
import { superAgentSessionKey } from "./useSuperAgentSessionsList.ts"

export function useSessionReference(
  targetSource: MaybeRefOrGetter<SessionRefTarget | undefined>,
  fallbackTitleSource?: MaybeRefOrGetter<string | undefined>,
) {
  const { t } = useI18n()
  const account = useAccountSession()
  const runtimes = useMachineRuntimes()
  const router = inject(routerKey, undefined) ?? appRouter
  const resourceContext = inject(agentResourceContextKey, undefined)
  const fleet = useFleetStore()
  const agents = useAgentSessionsStore()
  const newWindow = useOpenInNewWindow()

  function findMachine(id: string | undefined) {
    if (!id) return undefined
    const teamId = account?.teamId.value
    const remote = account?.machines.value.find(item => item.id === id && (!teamId || item.teamId === teamId))
    if (remote) return { name: remote.name, online: remote.online, local: remote.id === account?.localMachineId.value }
    return fleet.findMachine(id)
  }

  const state = computed(() => {
    const target = toValue(targetSource)
    const fallbackTitle = toValue(fallbackTitleSource)?.trim() || undefined
    const isOwnerAgent = target?.kind === "owner_agent"
    const ctx = resourceContext?.value?.target
    const currentMachineId = ctx?.kind === "machine" ? ctx.machineId : (fleet.targetId ?? account?.machineId.value)
    const machineId = !target || isOwnerAgent ? target?.machineId : (target.machineId ?? currentMachineId)
    const isCrossMachine = Boolean(target?.kind === "session" && target.machineId && currentMachineId && target.machineId !== currentMachineId)
    const machine = findMachine(machineId)

    let targetFleet: typeof fleet | undefined = fleet
    let targetAgents: typeof agents | undefined = agents
    if (machineId && fleet.targetId && machineId !== fleet.targetId) {
      const runtime = runtimes?.opened.get(machineId)
      targetFleet = runtime ? useFleetStore(runtime.state) : undefined
      targetAgents = runtime ? useAgentSessionsStore(runtime.state) : undefined
    }
    const loc = target?.kind === "session" ? targetFleet?.findSession(target.sessionId) : undefined
    const session = target?.kind === "session" ? (targetAgents?.sessions[target.sessionId] ?? loc?.session) : undefined

    let title = fallbackTitle ?? ""
    if (isOwnerAgent) title = fallbackTitle || t("superAgent.title")
    else if (target) title = session?.title?.trim() || fallbackTitle || t("agent.sessionFallback", { id: target.sessionId })

    let working: SessionActivity | "archiving" | false = false
    if (target?.kind === "session") working = session?.archiveState === "archiving" ? "archiving" : (targetAgents?.isWorking(target.sessionId) || false)

    let canOpen = false
    if (isOwnerAgent) canOpen = Boolean(router)
    else if (target) canOpen = isCrossMachine ? Boolean(account && machine) : Boolean(router || account)

    const unreadKind = session ? sessionUnreadKind(session) : false
    const sessionPath = target?.kind === "session" ? `/sessions/${encodeURIComponent(target.sessionId)}` : undefined
    return {
      target, title, machineId, isCrossMachine, working, canOpen,
      machineName: machine?.name ?? (isCrossMachine ? machineId : undefined),
      machineLocal: machine?.local ?? false,
      workspaceName: loc?.workspace?.name,
      providerIcon: loc?.session.providerIcon,
      providerTemplate: loc?.session.providerTemplate,
      archiveState: session?.archiveState,
      unread: Boolean(unreadKind),
      unreadKind,
      offline: Boolean(target && !(isOwnerAgent && !target.machineId) && machine?.online === false),
      canOpenInNewWindow: Boolean(
        target?.kind === "session"
        && canOpen
        && newWindow.canOpen({ mode: "chromeless", path: sessionPath }),
      ),
    }
  })

  function open(event?: MouseEvent, forceNewWindow = false): boolean {
    const info = state.value
    if (!info.target || !info.canOpen) return false
    const inNewWindow = forceNewWindow || Boolean(event && (event.metaKey || event.ctrlKey || event.button === 1))
    if (inNewWindow && info.target.kind === "session" && info.canOpenInNewWindow) {
      if (event?.button === 1) event.preventDefault()
      newWindow.openRoute(
        { name: "session", params: { sessionId: info.target.sessionId } },
        { mode: "chromeless", ...(info.machineId ? { machineId: info.machineId } : {}) },
      )
      return true
    }
    if (info.target.kind === "owner_agent") {
      const key = superAgentSessionKey({ sessionId: info.target.sessionId, engine: info.target.machineId ? "byoa" : "hosted", machineId: info.target.machineId ?? null })
      void router.push({ name: "super-agent", query: { session: key } })
      return true
    }
    const baseRoute: RouteLocationRaw = {
      name: "session",
      params: { sessionId: info.target.sessionId },
      query: info.target.entryId ? { entry: info.target.entryId } : undefined,
    }
    pushMachineRoute(router, account, info.machineId, baseRoute)
    return true
  }

  return { state, open }
}
