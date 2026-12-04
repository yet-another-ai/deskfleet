/** One ticket owns the deliverable. Each assignment keeps its own worker and execution receipts. */
export interface ObjectiveAssignmentPlan {
  key: string
  role: "implement" | "verify" | "work"
  title: string
  scope: string
  provider?: string
  baseBranch?: string
  /** Zero-based indices into this assignment’s explicitly selected message attachments. */
  attachmentIndices?: number[]
  dependsOn: string[]
  required: boolean
}

export interface ObjectiveEvidence {
  intentId: string
  criteriaVersion: number
  sessionId: string
  messageId: string
  artifact: string
  conclusion: string
  references: string[]
  verdict: "delivered" | "verified" | "rejected"
}

export interface ObjectiveAssignment extends ObjectiveAssignmentPlan {
  attachmentSourceMessageId?: string
  ticketId: string
  sessionId?: string
  state: "waiting" | "running" | "succeeded" | "blocked" | "stopped"
  intentId?: string
  evidence?: ObjectiveEvidence
  reason?: string
}

export interface WorkspaceObjective {
  sourceMessageId: string
  criteriaVersion: number
  criteria: string
  sharedConstraints: string[]
  assignments: ObjectiveAssignment[]
  state: "working" | "awaiting_owner" | "accepted" | "blocked" | "stopped"
  decisionId?: string
}
