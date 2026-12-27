import { snapshotIsWorking, type SessionActivity } from "../services/agent-conversation.ts"
import { useDocumentVisibility, useLocalStorage } from "@vueuse/core"
import { defineStore } from "pinia"
import { computed, hasInjectionContext, onScopeDispose, ref, watch } from "vue"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { onReplicaEvent } from "../composables/useRegistrationSync.ts"
import { useAgentSessionsStore } from "./agent-sessions.ts"
import { useFleetStore } from "./fleet.ts"
import { createRefreshQueue } from "./refresh-queue.ts"

export interface PinnedSession {
  machineId: string
  sessionId: string
  /** Retained on this device while another machine's history is unavailable. */
  title: string
}
export interface PinnedSessionItem extends PinnedSession, Pick<AgentSessionRecord, "lastCompletedSeq" | "lastReadSeq" | "markedUnreadSeq"> {
  machineName: string
  online: boolean
  archiveState?: AgentSessionRecord["archiveState"]
  context?: AgentSessionRecord["context"]
  working: SessionActivity | false
  loaded: boolean
}
type Metadata = Pick<AgentSessionRecord, "title" | "archiveState" | "context" | "lastEventSeq" | "lastCompletedSeq" | "lastReadSeq" | "markedUnreadSeq"> & { working: SessionActivity | false }
const key = (machineId: string, sessionId: string) => JSON.stringify([machineId, sessionId])

/** Personal device preferences; central machine IDs qualify machine-local Session IDs. */
export const usePinnedSessionsStore = defineStore("pinned-sessions", () => {
  const account = hasInjectionContext() ? useAccountSession() : undefined
  const visibility = useDocumentVisibility()
  const fleet = useFleetStore()
  const agents = useAgentSessionsStore()
  const scope = computed(() => {
    const user = account?.account.value.user
    return user && account?.teamId.value
      ? JSON.stringify([account.account.value.serverUrl, user.id, account.teamId.value]) : undefined
  })
  // Local fixtures and embedded demos have no account identity or shared storage.
  const saved = account
    ? useLocalStorage<Record<string, PinnedSession[]>>("deskfleet.pinned-sessions", {}, { writeDefaults: false, flush: "post" })
    : ref<Record<string, PinnedSession[]>>({})
  const pins = computed(() => account && !scope.value ? [] : saved.value[scope.value ?? "local"] ?? [])
  const metadata = ref<Record<string, Metadata>>({})
  const refreshes = createRefreshQueue()
  let disposed = false
  const machines = computed(() => account ? account.machines.value : fleet.machines)

  function sessionMetadata(machineId: string, sessionId: string): Partial<Metadata> {
    const loaded = fleet.machines.find(machine => machine.id === machineId)
    const local = machineId === fleet.targetId ? agents.sessions[sessionId] : undefined
    const summary = loaded?.sessions.find(session => session.id === sessionId)
      ?? loaded?.workspaces.flatMap(workspace => workspace.sessions).find(session => session.id === sessionId)
    const remote = metadata.value[key(machineId, sessionId)]
    const current = local ?? summary ?? remote
    return { working: machineId === fleet.targetId ? agents.isWorking(sessionId) : remote?.working, title: local?.title ?? summary?.title ?? remote?.title,
      archiveState: local?.archiveState ?? summary?.archiveState ?? remote?.archiveState,
      context: local?.context ?? summary?.context ?? remote?.context,
      lastCompletedSeq: current?.lastCompletedSeq, lastReadSeq: current?.lastReadSeq, markedUnreadSeq: current?.markedUnreadSeq,
    }
  }
  const items = computed<PinnedSessionItem[]>(() => pins.value.flatMap(pin => {
    const machine = machines.value.find(machine => machine.id === pin.machineId)
    if (!machine) return []
    const current = sessionMetadata(pin.machineId, pin.sessionId)
    return [{ ...pin, working: current.working ?? false, title: current.title ?? pin.title, archiveState: current.archiveState, context: current.context,
      lastCompletedSeq: current.lastCompletedSeq, lastReadSeq: current.lastReadSeq, markedUnreadSeq: current.markedUnreadSeq,
      machineName: machine.name, online: machine.online, loaded: fleet.machines.some(machine => machine.id === pin.machineId) }]
  }))

  function isPinned(machineId: string, sessionId: string): boolean {
    return pins.value.some(pin => pin.machineId === machineId && pin.sessionId === sessionId)
  }
  function save(values: PinnedSession[]): void {
    if (account && !scope.value) return
    saved.value = { ...saved.value, [scope.value ?? "local"]: values }
  }
  function pin(machineId: string, sessionId: string, title: string): void {
    if (account && !scope.value || !machines.value.some(machine => machine.id === machineId) || isPinned(machineId, sessionId)) return
    if (sessionMetadata(machineId, sessionId).archiveState === "archived") return
    save([...pins.value, { machineId, sessionId, title }])
  }
  function unpin(machineId: string, sessionId: string): void {
    refreshes.cancel(key(machineId, sessionId))
    save(pins.value.filter(pin => pin.machineId !== machineId || pin.sessionId !== sessionId))
    delete metadata.value[key(machineId, sessionId)]
  }
  async function refresh(changed?: { machineId: string; sessionId?: string }): Promise<void> {
    const teamId = account?.teamId.value
    if (disposed || !account || !scope.value || !teamId || visibility.value === "hidden") return
    const remote = items.value.filter(item => !item.loaded && (!changed ||
      (changed.machineId === item.machineId && (!changed.sessionId || changed.sessionId === item.sessionId))))
    await Promise.all(remote.map(item => refreshes.request(key(item.machineId, item.sessionId), async (latest, owned) => {
      try {
        const rows = await account.readSidebarSession(teamId, item.machineId, item.sessionId)
        const snapshot = rows.find(row => row.session.id === item.sessionId)
        if (!snapshot || !owned() || !isPinned(item.machineId, item.sessionId) || fleet.machines.some(machine => machine.id === item.machineId)) return
        // Ordinary watermarks can advance during a burst. Removing the pin
        // itself must wait until no more recent archive hint is pending.
        if (snapshot.session.archiveState === "archived" && !latest()) return
        const id = key(item.machineId, item.sessionId)
        const previous = metadata.value[id]
        if (previous && BigInt(previous.lastEventSeq) > BigInt(snapshot.session.lastEventSeq)) return
        metadata.value[id] = {
          lastEventSeq: snapshot.session.lastEventSeq,
          working: snapshotIsWorking(snapshot), title: snapshot.session.title, archiveState: snapshot.session.archiveState, context: snapshot.session.context,
          lastCompletedSeq: snapshot.session.lastCompletedSeq, lastReadSeq: snapshot.session.lastReadSeq, markedUnreadSeq: snapshot.session.markedUnreadSeq,
        }
        if (snapshot.session.archiveState === "archived") {
          save(pins.value.filter(pin => pin.machineId !== item.machineId || pin.sessionId !== item.sessionId))
        }
      } catch { /* Keep the cached title when this machine's retained history is unavailable. */ }
    })))
  }

  watch(scope, () => { refreshes.clear(); metadata.value = {} }, { flush: "sync" })
  // A saved pin survives roster removal. Retire both the current read and
  // its queued refresh before the same Machine ID can appear again.
  if (account) watch(() => account.machines.value.map(machine => machine.id), ids => {
    const listed = new Set(ids)
    for (const pin of pins.value) {
      if (listed.has(pin.machineId)) continue
      const id = key(pin.machineId, pin.sessionId)
      refreshes.cancel(id)
      delete metadata.value[id]
    }
  }, { flush: "sync" })
  watch(() => JSON.stringify([scope.value, visibility.value, pins.value.map(pin => key(pin.machineId, pin.sessionId)),
    machines.value.map(machine => machine.id), fleet.machines.map(machine => machine.id)]), () => { void refresh() }, { immediate: true })
  watch(items, values => {
    const current = new Map(values.map(item => [key(item.machineId, item.sessionId), item]))
    const remaining = pins.value
      .filter(pin => {
        const item = current.get(key(pin.machineId, pin.sessionId))
        // Remote pins are removed only by a fresh read; another scope may have restored and re-pinned them.
        return !item?.loaded || item.archiveState !== "archived"
      })
      .map(pin => ({ ...pin, title: current.get(key(pin.machineId, pin.sessionId))?.title ?? pin.title }))
    if (remaining.length !== pins.value.length || remaining.some((pin, index) => pin.title !== pins.value[index]!.title)) {
      save(remaining)
    }
  }, { immediate: true })
  const unsubscribe = account && onReplicaEvent(account, event => {
    if (event.type === "connection" && event.connected) void refresh()
    else if (event.type === "catalogChanged" && event.teamId === account.teamId.value) void refresh(event)
  }, true)
  onScopeDispose(() => { disposed = true; refreshes.clear(); unsubscribe?.() })
  return { pins, items, isPinned, pin, unpin, refresh }
})
