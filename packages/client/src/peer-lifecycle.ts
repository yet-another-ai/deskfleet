/**
 * Setup spans grant issuance, SDP exchange, and ICE traversal. Mobile NAT
 * traversal regularly takes several seconds, so a short deadline aborts peers
 * that would still connect.
 */
export const PEER_SETUP_TIMEOUT_MS = 120_000

/** `disconnected` is transient during network switches and app suspension. */
export const PEER_DISCONNECT_GRACE_MS = 30_000

/** Bounded in-flight HTTP trickle-ICE uploads so LAN host candidates do not stall behind slower entries. */
export const ICE_CANDIDATE_UPLOAD_CONCURRENCY = 6

export interface IceCandidateQueue<T> {
  /** Queue a candidate in priority order (FIFO within the same rank) and flush when started. */
  enqueue(candidate: T): void
  /** Allow queued and future candidates to upload. */
  start(): void
  /** Discard unsent candidates and ignore settlements from in-flight uploads. */
  stop(): void
}

/**
 * Prefer direct IPv4 UDP host paths, then other host paths, reflexive paths and relays.
 */
function iceCandidatePriority(candidate: { candidate: string }): number {
  const parts = candidate.candidate.trim().split(/\s+/u)
  const protocol = parts[2]?.toLowerCase()
  const address = parts[4] ?? ""
  const type = parts[7]?.toLowerCase()
  if (type === "host") {
    const isIpv4 = /^\d+\.\d+\.\d+\.\d+$/u.test(address)
    return protocol === "udp" && isIpv4 ? 0 : 1
  }
  if (type === "srflx" || type === "prflx") return 2
  return 3
}

export function createIceCandidateQueue<T extends { candidate: string }>(options: {
  send(candidate: T): Promise<void>
  onError(error: unknown): void
  concurrency?: number
}): IceCandidateQueue<T> {
  const limit = Math.max(1, options.concurrency ?? ICE_CANDIDATE_UPLOAD_CONCURRENCY)
  const pending: { value: T; priority: number }[] = []
  let active = false
  let stopped = false
  let inFlight = 0
  let sendingEndMarker = false

  async function upload(candidate: T): Promise<void> {
    inFlight++
    const endMarker = candidate.candidate === ""
    if (endMarker) sendingEndMarker = true
    try { await options.send(candidate) }
    catch (error) { if (!stopped) options.onError(error) }
    finally {
      inFlight--
      if (endMarker) sendingEndMarker = false
      drain()
    }
  }

  function drain(): void {
    while (active && !stopped && !sendingEndMarker && inFlight < limit && pending.length > 0) {
      // An empty trickle signals end-of-candidates. Deliver everything before it first.
      if (pending[0]!.value.candidate === "" && inFlight > 0) return
      void upload(pending.shift()!.value)
    }
  }

  return {
    enqueue(candidate) {
      if (stopped) return
      const priority = iceCandidatePriority(candidate)
      let index = pending.length
      while (index > 0) {
        const previous = pending[index - 1]!
        if (previous.value.candidate === "" || previous.priority <= priority) break
        index--
      }
      pending.splice(index, 0, { value: candidate, priority })
      drain()
    },
    start() {
      if (stopped || active) return
      active = true
      drain()
    },
    stop() {
      stopped = true
      pending.length = 0
    },
  }
}

export interface PeerDisconnectGuard {
  /** Feed peer connection states; only a sustained `disconnected` fails. */
  update(state: string): void
  /** Stop a pending failure when the peer is deliberately replaced or closed. */
  clear(): void
}

/** A `disconnected` peer can recover when the network returns; `failed` cannot. */
export function createPeerDisconnectGuard(
  failed: () => void,
  graceMs = PEER_DISCONNECT_GRACE_MS,
): PeerDisconnectGuard {
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    update(state) {
      if (state.toLowerCase() === "disconnected") {
        timer ??= setTimeout(() => {
          timer = undefined
          failed()
        }, graceMs)
        return
      }
      clearTimeout(timer)
      timer = undefined
    },
    clear() {
      clearTimeout(timer)
      timer = undefined
    },
  }
}
