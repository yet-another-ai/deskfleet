import type { AgentSignalingApi } from "@deskfleet/client/agent"
import type { AgentEvent, AgentMethods } from "@deskfleet/protocol/agent"
import { AgentClient } from "./agent-client.ts"

type HistoryParams = AgentMethods["_deskfleet/session/history"]["params"]

/** One extra logical stream on the existing machine Mux. Never dial a second RTC peer for history. */
export class AgentHistoryStream {
  readonly #api: AgentSignalingApi
  #current?: { client: AgentClient; ready: Promise<unknown> }

  constructor(api: AgentSignalingApi) { this.#api = api }

  async page(params: HistoryParams, fallback: () => Promise<AgentEvent[]>): Promise<AgentEvent[]> {
    if (!this.#api.connectChannel || !this.#api.history?.parallel?.()) return fallback()
    if (!this.#current) {
      const client = new AgentClient(this.#api, state => {
        if ((state === "idle" || state === "error") && this.#current?.client === client) this.#current = undefined
      }, () => {})
      this.#current = { client, ready: client.call("initialize", { protocolVersion: 1 }) }
    }
    const stream = this.#current
    try {
      await stream.ready
      if (this.#current !== stream) throw new Error("History stream closed")
      return await stream.client.call<AgentEvent[]>("_deskfleet/session/history", params)
    } catch {
      // A failed sibling must not close the interactive channel. Only retry a read.
      if (this.#current === stream) this.close()
      return fallback()
    }
  }

  close(): void {
    const stream = this.#current
    this.#current = undefined
    stream?.client.close()
  }
}
