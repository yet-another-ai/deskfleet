import { useEventListener, useIntervalFn } from "@vueuse/core"
import { markRaw } from "vue"
import { APP_BACKGROUND_EVENT, APP_FOREGROUND_EVENT } from "@deskfleet/client/app-foreground"
import type { CentralApi, CentralEvent, Machine } from "@deskfleet/client/central"
import { CentralRequestError } from "@deskfleet/client/request-diagnostics"
import { RegistrationSync, type SyncObservation } from "@deskfleet/client/registration-sync"
import type { AccountSession } from "./useAccountSession.ts"

/** Raw socket signals only wake the reader. Secondary views receive
 * coalesced invalidations even when a Team probe found the missing change. */
export function onReplicaEvent(account: AccountSession, listener: (event: CentralEvent) => void, sessions = false) {
  if (!account.sync) return account.central.onEvent(listener)
  const unsubscribe = account.central.onEvent(event => { if (event.type !== "catalogChanged") listener(event) })
  const stop = account.sync.onInvalidation((teamId, machineId, ids) => {
    if (teamId !== account.teamId.value) return
    if (!ids) listener({ type: "catalogChanged", teamId, machineId })
    else if (sessions) for (const sessionId of ids) listener({ type: "catalogChanged", teamId, machineId, sessionId })
  })
  return () => { unsubscribe(); stop() }
}

// The Performance panel and PerformanceObserver can inspect the last bounded
// window. Never put an account, URL, Session ID or event body in a measure.
const measure = "deskfleet.sync"
function timings() {
  let count = 0
  let frame: number | undefined
  const waiting = new Map<SyncObservation, number>()
  function record(sample: SyncObservation, start: number) {
    if (count++ % 256 === 0) performance.clearMeasures(measure)
    performance.measure(measure, { start, detail: sample })
  }
  function observe(sample: SyncObservation) {
    if (sample.result === "current" || !performance.measure || !performance.clearMeasures) return
    const start = performance.now() - sample.elapsedMs
    if (sample.result === "retry" || !window.requestAnimationFrame || document.hidden || waiting.size >= 256)
      return record(sample, start)
    waiting.set(sample, start)
    frame ??= window.requestAnimationFrame(() => {
      frame = undefined
      const now = performance.now()
      for (const [entry, time] of waiting) record({ ...entry, frameMs: now - time }, time)
      waiting.clear()
    })
  }
  return { observe, clear() {
    if (frame !== undefined) window.cancelAnimationFrame(frame)
    frame = undefined
    waiting.clear()
    performance.clearMeasures?.(measure)
  } }
}

const PROBE_INTERVAL_MS = 3_000
const PROBE_BACKOFF_MAX_MS = 30_000

/** The account owns polling, so opening more views adds no heartbeat
 * traffic. A scope change invalidates both roster and change-page reads. */
export function useRegistrationSync(api: CentralApi, owner: () => string, team: () => string | undefined,
  machines: () => readonly Machine[], refreshRoster: () => Promise<boolean>, refreshAccount: () => Promise<void>) {
  const stats = timings()
  const sync = markRaw(new RegistrationSync((teamId, machineId, position) => api.syncChanges(teamId, machineId, position), owner, stats.observe))
  let disposed = false
  let background = false
  let pending: string | undefined
  let retryQueued = false
  let generation = 0
  let failures = 0
  let nextProbeAt = 0
  let roster = new Map<string, { epoch: string; rosterSeq: string }>()
  const hidden = () => background || document.visibilityState === "hidden"
  const resetBackoff = () => { failures = 0; nextProbeAt = 0 }
  async function probe(scheduled = false) {
    if (!scheduled) resetBackoff()
    const teamId = team()
    const scope = owner()
    if (disposed || !teamId || hidden()) return
    if (pending === scope) {
      if (!scheduled) retryQueued = true
      return
    }
    if (scheduled && Date.now() < nextProbeAt) return
    pending = scope
    const token = ++generation
    let watermarkLoaded = false
    try {
      const { machines: remote } = await api.syncWatermarks(teamId)
      watermarkLoaded = true
      if (disposed || token !== generation || scope !== owner()) return
      resetBackoff()
      if (hidden()) return
      sync.reconcile(teamId, remote)
      const current = new Map(machines().map(row => [row.id, row]))
      const changed = current.size !== remote.length || remote.some(row => {
        const local = current.get(row.machineId)
        const prior = roster.get(row.machineId)
        return !local || local.name !== row.name || local.online !== row.online
          || (prior ? prior.epoch !== row.epoch || prior.rosterSeq !== row.rosterSeq : row.rosterSeq !== "0")
      })
      if (changed && !await refreshRoster()) return
      if (token === generation && scope === owner()) roster = new Map(remote.map(row => [row.machineId, row]))
    } catch (error) {
      if (!disposed && token === generation && scope === owner()) {
        if (!watermarkLoaded && !retryQueued) {
          const delay = Math.min(PROBE_BACKOFF_MAX_MS, PROBE_INTERVAL_MS * 2 ** Math.min(++failures, 4))
          nextProbeAt = Date.now() + delay
        }
        if (error instanceof CentralRequestError && [401, 403].includes(error.diagnostics.status ?? 0)) await refreshAccount()
      }
      // The next probe is independent of WebSocket health and UI activity.
      // Central's background request reporter owns transport diagnostics.
    } finally {
      if (token === generation) {
        pending = undefined
        if (retryQueued) {
          retryQueued = false
          if (!disposed && scope === owner() && !hidden()) void probe()
        }
      }
    }
  }

  const poll = useIntervalFn(() => { void probe(true) }, PROBE_INTERVAL_MS, { immediate: false })
  function visibility(check = true) {
    sync.pause(hidden())
    if (hidden()) poll.pause()
    else {
      poll.resume()
      if (check) void probe()
    }
  }
  const unlisten = [
    useEventListener(document, "visibilitychange", () => visibility()),
    useEventListener(window, APP_BACKGROUND_EVENT, () => { background = true; visibility() }),
    useEventListener(window, APP_FOREGROUND_EVENT, () => { background = false; visibility() }),
    useEventListener(window, "online", () => { void probe() }),
  ]
  visibility(false)
  function clear() {
    generation++
    pending = undefined
    retryQueued = false
    resetBackoff()
    roster.clear()
    sync.clear()
    stats.clear()
  }
  return {
    sync, clear, probe: () => probe(),
    dispose() {
      disposed = true
      clear()
      poll.pause()
      for (const stop of unlisten) stop()
      sync.dispose()
    },
  }
}
