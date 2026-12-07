import { usePlatformClient } from "../composables/usePlatformClient.ts"
import { captureAnalyticsContext } from "../services/analytics.ts"
import { defineStore } from "pinia"
import { computed, onScopeDispose, reactive, ref } from "vue"
import type { RelayDeniedReason } from "@deskfleet/client/relay"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import { TerminalClient, type TerminalConnectionState, type TerminalListener } from "../services/terminal-client.ts"

interface TerminalTransportStatus {
  state: TerminalConnectionState
  error: string | null
  relayDeniedReason?: RelayDeniedReason
}

export interface TerminalAttachOptions {
  cols?: number
  rows?: number
  independent?: boolean
}

export interface TerminalAttachment {
  readonly ready: Promise<TerminalSummary>
  readonly relayDeniedReason: () => RelayDeniedReason | undefined
  input(data: string): Promise<void>
  resize(cols: number, rows: number): Promise<null>
  detach(): void
}

/** Shell lifecycle uses signaling; Mux gives each terminal its own stream on one peer. */
export const useTerminalsStore = defineStore("terminals", () => {
  const platformClient = usePlatformClient()
  const sessions = ref<TerminalSummary[]>([])
  /** Whether the daemon's complete terminal list has been loaded at least once. */
  const loaded = ref(false)
  const sharedState = ref<TerminalConnectionState>("idle")
  const streamStates = ref<Record<string, TerminalTransportStatus>>({})
  // A live terminal remains usable during signaling loss even if a sibling fails.
  const state = computed<TerminalConnectionState>(() => {
    const states = [sharedState.value, ...Object.values(streamStates.value).map(status => status.state)]
    return states.includes("connected") ? "connected" : states.includes("connecting") ? "connecting" : states.includes("error") ? "error" : "idle"
  })
  const error = ref<string | null>(null)
  const relayDeniedReason = ref<RelayDeniedReason>()
  /** The shell last shown in each terminal window owner. */
  const selected = ref<Record<string, string>>({})
  /** The title each shell's running program last reported; replay restores it after reattaching. */
  const titles = ref<Record<string, string>>({})
  let client: TerminalClient | null = null
  const attachments = new Map<string, TerminalAttachment>()
  let refreshing: Promise<void> | null = null
  let refreshChanges: Map<string, TerminalSummary | null> | null = null
  const opening = new Map<string, Promise<TerminalSummary>>()
  const unsubscribe = platformClient.terminal.onSessionEvent((event) => {
    if (event.kind === "terminalChanged") remember(event.terminal)
    else forget(event.terminalId)
  })

  function transportStatus(sessionId: string): TerminalTransportStatus {
    return streamStates.value[sessionId] ?? { state: sharedState.value, error: error.value, relayDeniedReason: relayDeniedReason.value }
  }

  function newClient(sessionId?: string): TerminalClient {
    const status = sessionId ? reactive<TerminalTransportStatus>({ state: "idle", error: null }) : undefined
    if (sessionId && status) streamStates.value[sessionId] = status
    return new TerminalClient(platformClient.terminal, (next, detail, relayReason) => {
      if (status) {
        status.state = next
        status.error = detail ?? null
        status.relayDeniedReason = relayReason
      } else {
        sharedState.value = next
        error.value = detail ?? null
        relayDeniedReason.value = relayReason
      }
    }, (event) => {
      if (event.kind !== "exit") return
      const terminal = sessions.value.find(({ id }) => id === event.sessionId)
      if (terminal) remember({ ...terminal, status: "exited", exitCode: event.exitCode })
    })
  }

  function remember(summary: TerminalSummary): TerminalSummary {
    refreshChanges?.set(summary.id, summary)
    const index = sessions.value.findIndex(({ id }) => id === summary.id)
    if (index === -1) sessions.value.push(summary)
    else sessions.value[index] = summary
    return summary
  }

  function forget(sessionId: string): void {
    refreshChanges?.set(sessionId, null)
    sessions.value = sessions.value.filter(({ id }) => id !== sessionId)
  }

  function refresh(): Promise<void> {
    if (refreshing) return refreshing
    const changes = new Map<string, TerminalSummary | null>()
    refreshChanges = changes
    refreshing = platformClient.terminal.list().then((result) => {
      // Events and completed commands received after the request supersede its snapshot.
      const merged = new Map(result.map(summary => [summary.id, summary]))
      for (const [id, summary] of changes) {
        if (summary) merged.set(id, summary)
        else merged.delete(id)
      }
      sessions.value = [...merged.values()]
      loaded.value = true
      error.value = null
      relayDeniedReason.value = undefined
    }).catch((reason: unknown) => {
      error.value = reason instanceof Error ? reason.message : String(reason)
      relayDeniedReason.value = undefined
    }).finally(() => { refreshing = null; refreshChanges = null })
    return refreshing
  }

  /** A `worktreeId` makes the terminal its Session's; without `cwd` it starts in the Worktree's first directory. */
  async function create(options: { cwd?: string; worktreeId?: string; cols?: number; rows?: number } = {}): Promise<TerminalSummary> {
    error.value = null
    relayDeniedReason.value = undefined
    const track = captureAnalyticsContext()
    const { cols = 80, rows = 24, cwd, worktreeId } = options
    const summary = remember(await platformClient.terminal.dial({
      mode: "create", terminalId: crypto.randomUUID(), cols, rows,
      ...(cwd === undefined ? {} : { cwd }), ...(worktreeId === undefined ? {} : { worktreeId }),
    }))
    if (worktreeId !== undefined) selected.value[worktreeId] = summary.id
    track("terminal_created", { scope: worktreeId !== undefined ? "worktree" : "machine" })
    return summary
  }

  /** Reopening a panel during startup shares its first shell instead of creating another. */
  function ensureWorktreeTerminal(worktreeId: string): Promise<TerminalSummary> {
    const pending = opening.get(worktreeId)
    if (pending) return pending
    const operation = (async () => {
      await refresh()
      if (error.value) throw new Error(error.value)
      return sessions.value.find(terminal => terminal.worktreeId === worktreeId && terminal.kind !== "acp") ?? create({ worktreeId })
    })().finally(() => { opening.delete(worktreeId) })
    opening.set(worktreeId, operation)
    return operation
  }

  function attach(sessionId: string, listener: TerminalListener, options: TerminalAttachOptions = {}): TerminalAttachment {
    const independent = Boolean(options.independent)
    if (!independent) attachments.get(sessionId)?.detach()
    let localRelayReason: RelayDeniedReason | undefined
    const isolated = independent || Boolean(platformClient.terminal.multiplexed)
    const active = independent
      ? new TerminalClient(platformClient.terminal, (_next, _detail, relayReason) => { localRelayReason = relayReason })
      : isolated ? newClient(sessionId) : (client ??= newClient())
    const unsubscribe = active.subscribe(sessionId, listener)
    let detached = false
    const rememberAttachment = (summary: TerminalSummary) => {
      if (independent) return summary
      const observed = sessions.value.find(terminal => terminal.id === sessionId)
      // A short command can exit while the attachment response is in flight.
      return remember(summary.status === "running" && observed && observed.status !== "running" ? observed : summary)
    }
    const ready = (async () => {
      if (!platformClient.terminal.connectChannel) {
        const dialed = await platformClient.terminal.dial({ mode: "resume", terminalId: sessionId })
        if (detached) throw new Error("Terminal attachment was cancelled")
        rememberAttachment(dialed)
      }
      const params = options.cols !== undefined && options.rows !== undefined
        ? { sessionId, cols: options.cols, rows: options.rows }
        : { sessionId }
      const attached = await active.call("attach", params)
      if (detached) {
        if (!isolated && !attachments.has(sessionId)) await active.call("detach", { sessionId }).catch(() => {})
        throw new Error("Terminal attachment was cancelled")
      }
      return rememberAttachment(attached)
    })()
    const handle: TerminalAttachment = {
      ready,
      relayDeniedReason: independent ? () => localRelayReason : () => transportStatus(sessionId).relayDeniedReason,
      input: data => detached ? Promise.reject(new Error("Terminal attachment was closed")) : active.input(sessionId, data),
      resize: (cols, rows) => detached ? Promise.reject(new Error("Terminal attachment was closed")) : active.call("resize", { sessionId, cols, rows }),
      detach: () => {
        if (detached) return
        detached = true
        if (isolated) active.close()
        unsubscribe()
        if (!independent && attachments.get(sessionId) === handle) {
          attachments.delete(sessionId)
          delete streamStates.value[sessionId]
        }
      },
    }
    if (!independent) attachments.set(sessionId, handle)
    return handle
  }

  async function hangup(sessionId: string): Promise<void> {
    await platformClient.terminal.hangup(sessionId)
    forget(sessionId)
    delete titles.value[sessionId]
  }

  function closeTransport(): void {
    for (const attachment of [...attachments.values()]) attachment.detach()
    attachments.clear()
    client?.close(); client = null
    streamStates.value = {}
    sharedState.value = "idle"
    error.value = null
    relayDeniedReason.value = undefined
  }
  onScopeDispose(() => { unsubscribe(); closeTransport() })
  return { sessions, loaded, state, error, relayDeniedReason, selected, titles, transportStatus, refresh, create, ensureWorktreeTerminal, attach, hangup, closeTransport }
})
