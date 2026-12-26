/** Personal notes in this Team. Undo applies only to corrections, never to forgotten notes. */
export interface SuperAgentNote {
  key: string
  fact: string
  kind: "role" | "preference" | "decision" | "lesson" | "fact"
  revision: number
  updatedAt: number
  sourceSessionId?: string
}

export interface SuperAgentMemory {
  notes: SuperAgentNote[]
  /** Previous versions, newest first. */
  history: SuperAgentNote[]
  /** Waiting for explicit confirmation. Excluded from model recall. */
  suggestions: SuperAgentNote[]
}

export type SuperAgentMemoryEdit = { operationId: string; key: string } & (
  | { action: "remember"; fact: string; kind?: SuperAgentNote["kind"]; revision?: number }
  | { action: "forget" | "undo" | "confirm" | "dismiss"; revision: number }
)

export interface SuperAgentMemoryResult {
  ok: boolean
  status: "saved" | "unchanged" | "forgotten" | "not_found" | "undone" | "dismissed" | "replayed"
}
