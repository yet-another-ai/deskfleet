import type { AgentEvent, AgentPreview } from "@deskfleet/protocol/agent"

interface PreviewStream { id: string; base: bigint; events: AgentEvent[]; received: number; bytes: number }

/** Volatile display tails never become history cursors or durable journal entries. */
export class AgentPreviews {
  readonly #streams = new Map<string, PreviewStream>()

  receive(preview: AgentPreview): boolean {
    let stream = this.#streams.get(preview.sessionId)
    if (stream?.id !== preview.streamId) {
      if (preview.offset !== 0) throw new Error("Agent preview is missing its beginning")
      stream = { id: preview.streamId, base: BigInt(preview.baseSeq), events: [], received: 0, bytes: 0 }
      this.#streams.set(preview.sessionId, stream)
    }
    if (preview.offset > stream.received) throw new Error("Agent preview has a missing fragment")
    const before = stream.events.length
    const additions = preview.events.slice(stream.received - preview.offset)
    stream.received += additions.length
    // Leave the remainder to durable commits. Keep validating offsets so
    // a large speculative stream never causes a false disconnect.
    for (const event of additions) {
      const next = { ...event, seq: String(stream.base + BigInt(stream.events.length) + 1n) }
      stream.bytes += JSON.stringify(next).length * 2
      if (stream.bytes > 512 * 1024) break
      stream.events.push(next)
    }
    return stream.events.length > before
  }

  has(id: string): boolean { return this.#streams.has(id) }
  ids(): string[] { return [...this.#streams.keys()] }
  delete(id: string): void { this.#streams.delete(id) }

  after(id: string, sequence: string): AgentEvent[] {
    const stream = this.#streams.get(id)
    if (!stream) return []
    const offset = BigInt(sequence) - stream.base
    return offset >= BigInt(stream.events.length) ? [] : stream.events.slice(Number(offset > 0n ? offset : 0n))
  }

  committed(id: string, through: string): void {
    const stream = this.#streams.get(id)
    if (stream && BigInt(through) >= stream.base + BigInt(stream.received)) this.#streams.delete(id)
  }
}
