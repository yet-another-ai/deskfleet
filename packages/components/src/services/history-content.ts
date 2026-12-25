import type { AgentEvent, AgentInput } from "@deskfleet/protocol/agent"

type Block = AgentInput["content"][number]
export type HistoryBody = { sessionId: string; seq: string; count: number }
// Only the local projection may link a block to a journal read. Provider
// metadata is untrusted and cannot supply another Session's identifier.
const source = Symbol("history body")

export function historyBody(block: Block): HistoryBody | undefined {
  return (block as Block & { [source]?: HistoryBody })[source]
}

export function withHistoryBody(event: AgentEvent, block: Block): Block {
  if (!event.historyPart || event.historyPart.count < 2) return block
  const { sessionId, seq, historyPart: { count } } = event
  return Object.assign({}, block, { [source]: { sessionId, seq, count } })
}
