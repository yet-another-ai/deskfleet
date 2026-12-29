import type { CentralApi, Machine } from "./central.ts"
import { browserMuxPeer, type MuxPeerFactory } from "./mux-peer.ts"
import { connectMachineMux, type ConnectedMux, type MuxTarget } from "./mux-signaling.ts"
import { MUX_PREVIEW_STOPPED, MUX_PROFILE, type MuxPurpose } from "@deskfleet/protocol/mux"
import type { MuxStream } from "./mux/connection.ts"
import { PEER_SETUP_TIMEOUT_MS } from "./peer-lifecycle.ts"

const DISCONNECTED_STREAM_TIMEOUT_MS = 5_000
// Keep some room for interactive peers under the 16-grant login limit.
const PREVIEW_MACHINE_LIMIT = 12
const PREVIEW_IDLE_MS = 2_000

export type { MuxPeerFactory, MuxPeer, MuxPeerEvents } from "./mux-peer.ts"
export type { MuxTarget } from "./mux-signaling.ts"
export const supportsMachineMux = (machine: Pick<Machine, "capabilities">): boolean =>
  machine.capabilities.mux === MUX_PROFILE && machine.capabilities.muxServer === MUX_PROFILE
const keyOf = (target: MuxTarget) => JSON.stringify([target.teamId, target.machineId])
type PendingMux = Promise<ConnectedMux | undefined>

/** The authenticated central client owns transport lifetime, independent of individual views. */
export class MachineMuxRegistry {
  readonly #central: CentralApi
  readonly #factory: MuxPeerFactory
  readonly #known = new Map<string, boolean>()
  readonly #unsupported = new Set<string>()
  readonly #rosters = new Map<string, Promise<void>>()
  readonly #peers = new Map<string, PendingMux>()
  readonly #draining = new Set<PendingMux>()
  readonly #idlePreviews = new Map<string, { peer: ConnectedMux; timer: ReturnType<typeof setTimeout> }>()
  readonly #releasing = new Set<Promise<void>>()
  readonly #unsubscribe: () => void
  #scope = new AbortController()
  #closed = false

  constructor(central: CentralApi, factory: MuxPeerFactory) {
    this.#central = central; this.#factory = factory
    this.#unsubscribe = central.onEvent(event => {
      if (event.type === "accountChanged") void this.#reset()
      else if (event.type === "machinesChanged") {
        for (const key of this.#known.keys()) if ((JSON.parse(key) as string[])[0] === event.teamId) {
          this.#known.delete(key); this.#unsupported.delete(key)
        }
      }
    })
  }
  observe(machine: Machine): void {
    const key = keyOf({ teamId: machine.teamId, machineId: machine.id })
    if (!this.#closed && !this.#unsupported.has(key)) this.#known.set(key, supportsMachineMux(machine))
  }

  async #supports(target: MuxTarget, scope: AbortController): Promise<boolean> {
    const key = keyOf(target), cached = this.#known.get(key)
    if (cached !== undefined) return cached
    let loading = this.#rosters.get(target.teamId)
    if (!loading) {
      loading = this.#central.machines(target.teamId).then(machines => {
        if (scope !== this.#scope) return
        this.#known.set(key, false)
        for (const machine of machines) this.observe(machine)
      }).finally(() => { if (this.#rosters.get(target.teamId) === loading) this.#rosters.delete(target.teamId) })
      this.#rosters.set(target.teamId, loading)
    }
    await new Promise<void>((resolve, reject) => {
      const abort = () => finish(new Error("Machine account changed"))
      const timer = setTimeout(() => finish(new Error("Machine capability lookup timed out")), PEER_SETUP_TIMEOUT_MS)
      const finish = (error?: unknown) => {
        clearTimeout(timer); scope.signal.removeEventListener("abort", abort)
        if (error) reject(error); else resolve()
      }
      scope.signal.addEventListener("abort", abort, { once: true })
      void loading.then(() => finish(), finish)
      if (scope.signal.aborted) abort()
    })
    return this.#known.get(key) === true
  }

  #cancelRelease(key: string): void {
    clearTimeout(this.#idlePreviews.get(key)?.timer)
    this.#idlePreviews.delete(key)
  }

  #releasePreview(peer: ConnectedMux): void {
    // Closing removes the local entry immediately, before the server has
    // revoked its grant. Replacements must wait for that quota to be returned.
    const pending = peer.close()
    this.#releasing.add(pending)
    const clear = () => this.#releasing.delete(pending)
    void pending.then(clear, clear)
  }

  #releaseWhenIdle(key: string, peer: ConnectedMux): void {
    if (peer.connection.streamCount || peer.connection.closed || this.#idlePreviews.has(key)) return
    // Briefly retain the transport across card remounts and rapid scrolling.
    const timer = setTimeout(() => this.#releasePreview(peer), PREVIEW_IDLE_MS)
    this.#idlePreviews.set(key, { peer, timer })
  }

  async open(target: MuxTarget, purpose: MuxPurpose): Promise<MuxStream | undefined> {
    if (this.#closed) throw new Error("Machine transports are closed")
    const scope = this.#scope, key = keyOf(target)
    const existing = this.#peers.get(key)
    let pending: PendingMux
    if (existing) {
      pending = existing
      this.#cancelRelease(key)
    } else {
      if (purpose === "preview" && this.#peers.size + this.#draining.size >= PREVIEW_MACHINE_LIMIT) {
        const idle = this.#idlePreviews.values().next().value
        if (!idle) throw new Error("Too many machines open for live desktop previews")
        this.#releasePreview(idle.peer)
      }
      pending = (async () => {
        const supported = await this.#supports(target, scope)
        if (purpose === "preview" && this.#releasing.size) await Promise.allSettled(this.#releasing)
        if (scope.signal.aborted) throw new Error("Machine account changed")
        if (!supported) return undefined
        const connected = await connectMachineMux(this.#central, target, this.#factory, scope.signal, () => {
          this.#draining.delete(pending)
          if (this.#peers.get(key) !== pending) return
          this.#cancelRelease(key)
          this.#peers.delete(key)
        })
        if (connected) {
          connected.connection.onRemoteClose = (purpose, error) => {
            if (purpose !== "preview" || error !== MUX_PREVIEW_STOPPED || this.#peers.get(key) !== pending) return
            // Never replay a stopped request. The next open needs a fresh grant,
            // but the old peer still owns its siblings and counts toward quota.
            this.#peers.delete(key)
            this.#draining.add(pending)
          }
          connected.connection.onIdle = last => {
            if (this.#draining.has(pending)) this.#releasePreview(connected)
            else if (last === "preview") this.#releaseWhenIdle(key, connected)
          }
        }
        if (!connected && scope === this.#scope) { this.#known.set(key, false); this.#unsupported.add(key) }
        return connected
      })()
      this.#peers.set(key, pending)
      void pending.then(value => { if (!value && this.#peers.get(key) === pending) this.#peers.delete(key) }, () => {
        if (this.#peers.get(key) === pending) this.#peers.delete(key)
      })
    }
    const peer = await pending
    if (scope.signal.aborted) throw new Error("Machine account changed")
    if (!peer) return undefined
    if (purpose === "preview" && this.#draining.has(pending)) throw new Error(MUX_PREVIEW_STOPPED)
    // An older daemon treats unknown stream types as fatal to all four lanes.
    // Only send the new stream type when the grant confirms both endpoints.
    if (purpose === "preview" && !peer.preview) {
      this.#releaseWhenIdle(key, peer)
      return undefined
    }
    if (this.#peers.get(key) === pending) this.#cancelRelease(key)
    const stream = peer.connection.open(purpose)
    const abort = () => stream.close(new Error("Machine account changed"))
    scope.signal.addEventListener("abort", abort, { once: true })
    const timeoutMs = peer.disconnected ? DISCONNECTED_STREAM_TIMEOUT_MS : PEER_SETUP_TIMEOUT_MS
    const timer = setTimeout(() => {
      stream.close(new Error("Mux stream opening timed out"))
      if (peer.disconnected) void peer.close(new Error("Machine peer disconnected"))
    }, timeoutMs)
    try {
      await stream.ready
      if (scope.signal.aborted || stream.state === "closed") throw stream.error ?? new Error("Mux stream closed")
      return stream
    } finally { clearTimeout(timer); scope.signal.removeEventListener("abort", abort) }
  }
  async #reset(): Promise<void> {
    this.#scope.abort(); this.#scope = new AbortController()
    this.#releasing.clear()
    const peers = [...this.#peers.values(), ...this.#draining]
    this.#peers.clear(); this.#draining.clear(); this.#known.clear(); this.#unsupported.clear(); this.#rosters.clear()
    // Abort tears down immediately; late grant/factory results clean themselves up.
    await Promise.allSettled(peers.map(async pending => (await pending)?.close()))
  }
  async close(): Promise<void> { this.#closed = true; this.#unsubscribe(); await this.#reset() }
}

const registries = new WeakMap<CentralApi, Map<MuxPeerFactory, MachineMuxRegistry>>()
export function getMachineMux(central: CentralApi, factory: MuxPeerFactory = browserMuxPeer): MachineMuxRegistry {
  let hosts = registries.get(central)
  if (!hosts) { hosts = new Map(); registries.set(central, hosts) }
  let registry = hosts.get(factory)
  if (!registry) { registry = new MachineMuxRegistry(central, factory); hosts.set(factory, registry) }
  return registry
}
