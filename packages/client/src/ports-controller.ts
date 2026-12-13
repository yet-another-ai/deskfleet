import type { CentralApi } from "./central.ts"
import type { PortForward, PortForwardRequest, PortsApi } from "./ports.ts"
import type { PortConnection } from "./ports-signaling.ts"

export type OpenPortForward = (
  request: PortForwardRequest, failed: (error: Error) => void, signal: AbortSignal,
) => Promise<PortConnection>
interface OwnedForward {
  abort: AbortController
  pending: Promise<PortConnection>
  value?: PortForward
  closing?: Promise<void>
}

/** Listeners belong to one host or Session lease and close on account changes. */
export class PortForwards implements PortsApi {
  readonly #open: OpenPortForward
  readonly #entries = new Map<string, OwnedForward>()
  readonly #closing = new Set<Promise<void>>()
  readonly #unsubscribe: () => void
  #closed = false

  constructor(central: Pick<CentralApi, "onEvent">, open: OpenPortForward) {
    this.#open = open
    this.#unsubscribe = central.onEvent(event => {
      if (event.type === "accountChanged") void this.#clear().catch(error => console.error("Port forwarding cleanup failed", error))
    })
  }

  async start(request: PortForwardRequest, signal?: AbortSignal): Promise<PortForward> {
    signal?.throwIfAborted()
    if (this.#closed) throw new Error("Port forwarding is closed")
    const id = globalThis.crypto.randomUUID()
    // Copy caller-owned values before negotiation yields.
    const options = { ...request, target: { ...request.target } }
    // Defer the connector so even a synchronous failure can retire this entry.
    const entry: OwnedForward = {
      abort: new AbortController(),
      pending: Promise.resolve().then(() => this.#open(options, () => {
        void this.#retire(id, entry).catch(error => console.error("Port forwarding cleanup failed", error))
      }, entry.abort.signal)),
    }
    this.#entries.set(id, entry)
    const cancel = () => { void this.#retire(id, entry).catch(() => {}) }
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      const connection = await entry.pending
      if (this.#entries.get(id) !== entry) throw new Error("Port forwarding was cancelled")
      entry.value = {
        id, target: options.target, localHost: "127.0.0.1", localPort: connection.localPort,
        targetHost: options.targetHost ?? "127.0.0.1", targetPort: options.targetPort,
      }
      return this.#snapshot(entry.value)
    } catch (error) {
      await this.#retire(id, entry)
      throw error
    } finally {
      signal?.removeEventListener("abort", cancel)
    }
  }

  async list(): Promise<PortForward[]> {
    return [...this.#entries.values()].flatMap(entry => entry.value ? [this.#snapshot(entry.value)] : [])
  }

  async stop(id: string): Promise<void> {
    const entry = this.#entries.get(id)
    if (entry) await this.#retire(id, entry)
  }

  async close(): Promise<void> {
    if (this.#closed) return this.#clear()
    this.#closed = true
    this.#unsubscribe()
    await this.#clear()
  }

  #snapshot(value: PortForward): PortForward { return { ...value, target: { ...value.target } } }

  #retire(id: string, entry: OwnedForward): Promise<void> {
    if (entry.closing) return entry.closing
    this.#entries.delete(id)
    // Aborting signaling synchronously calls its failure callback. Publish the
    // cleanup first so that callback joins this retirement instead of starting another.
    const closing = Promise.resolve().then(async () => {
      const connection = await entry.pending.catch(() => undefined)
      await connection?.close()
    })
    entry.closing = closing
    this.#closing.add(closing)
    void closing.finally(() => { this.#closing.delete(closing) }).catch(() => {})
    entry.abort.abort()
    return closing
  }

  async #clear(): Promise<void> {
    for (const [id, entry] of this.#entries) this.#retire(id, entry)
    const results = await Promise.allSettled(this.#closing)
    const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : [])
    if (errors.length) throw new AggregateError(errors, "Failed to close port forwarding")
  }
}
