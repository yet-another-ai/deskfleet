import { randomUUID } from "node:crypto"
import { z } from "zod"
import type { AgentActor, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { ObjectiveAssignment, ObjectiveEvidence, WorkspaceObjective } from "@deskfleet/protocol/super-agent"
import type { ObjectiveRevision, ObjectiveRoute } from "./objective-route.ts"
import { assignmentConstraintsPrompt } from "./assignment-context.ts"
import {
  bumpVisibleSeq, effectiveWorkerSelection, note,
  type DispatchIntent, type StoredSuperMessage, type StoredSuperTicket, type SuperRoom, type SuperUserState,
} from "./state.ts"

export type ObjectiveOwner = StoredSuperTicket & { objective: WorkspaceObjective }
export type OwnerDecision = { disposition: "accept" | "revise" | "blocked"; text: string; assignmentKey?: string }
const field = z.string().trim().min(1).max(4000)
const reportSchema = z.object({
  verdict: z.enum(["delivered", "verified", "rejected"]), artifact: field, conclusion: field,
  references: z.array(field).min(1).max(20),
})
const ownerSchema = z.object({ actions: z.tuple([z.object({
  kind: z.literal("owner_decision"), disposition: z.enum(["accept", "revise", "blocked"]), text: field, assignmentKey: field.optional(),
})]) })

export function parseOwnerDecision(raw: unknown): OwnerDecision { return ownerSchema.parse(raw).actions[0] }

function publish(room: SuperRoom, parent: ObjectiveOwner, text: string) {
  parent.summary = text
  parent.updatedAt = new Date().toISOString()
  bumpVisibleSeq(room, note(room, text, { ticketId: parent.id, sourceMessageId: parent.objective.sourceMessageId }))
}

function selectAssignmentAttachments(source: StoredSuperMessage, indices: number[] | undefined) {
  if (!indices?.length) return {}
  if (!source.attachmentKeys?.length || indices.some(i => !Number.isSafeInteger(i) || !source.attachments?.[i])) {
    throw new Error("Select attachments from the current objective message")
  }
  return { attachmentIndices: [...new Set(indices)], attachmentSourceMessageId: source.id }
}

export function createObjective(room: SuperRoom, source: StoredSuperMessage, plan: ObjectiveRoute, provider: string): ObjectiveOwner {
  const now = new Date().toISOString()
  const assignments: ObjectiveAssignment[] = plan.assignments.map(item => ({
    ...item, ...selectAssignmentAttachments(source, item.attachmentIndices), ticketId: randomUUID(), state: "waiting",
  }))
  const parent: ObjectiveOwner = {
    id: randomUUID(), title: plan.title, scope: plan.criteria, latestAcceptance: plan.criteria, summary: "",
    provider, status: "working", updatedAt: now, objective: { sourceMessageId: source.id,
      criteriaVersion: 1, criteria: plan.criteria, sharedConstraints: plan.sharedConstraints, assignments, state: "working" },
  }
  room.tickets.push(parent)
  for (const assignment of assignments) {
    room.tickets.push({ id: assignment.ticketId, objectiveId: parent.id, title: assignment.title, scope: assignment.scope,
      readOnly: assignment.role === "verify", status: "queued", summary: "", provider: assignment.provider ?? provider, updatedAt: now })
  }
  publish(room, parent, assignments.map(a => a.title + (a.dependsOn.length ? " ← " + a.dependsOn.map(k => assignments.find(p => p.key === k)!.title).join(", ") : "")).join("\n"))
  return parent
}

function clearAttempt(a: ObjectiveAssignment, reason?: string) {
  a.state = "waiting"
  delete a.intentId
  delete a.evidence
  a.reason = reason
}

function repeatFrom(parent: ObjectiveOwner, key: string, findings: string, resumeTarget = false) {
  const invalidated = new Set([key])
  for (const a of parent.objective.assignments) {
    if (!invalidated.has(a.key) && !a.dependsOn.some(dep => invalidated.has(dep))) continue
    invalidated.add(a.key)
    if (a.state !== "stopped" || resumeTarget && a.key === key) clearAttempt(a, a.key === key ? findings : undefined)
  }
  parent.objective.state = "working"
  delete parent.objective.decisionId
  parent.status = "working"
}

export function reviseObjective(room: SuperRoom, action: ObjectiveRevision, source: StoredSuperMessage) {
  const parent = room.tickets.find(t => t.id === action.ticketId)
  if (!parent?.objective || parent.archiveState || parent.objective.state === "stopped") throw new Error("Select an active objective")
  const obj = parent.objective
  for (const selection of action.assignmentAttachments ?? []) {
    const assignment = obj.assignments.find(a => a.key === selection.key)
    if (!assignment) throw new Error("Unknown assignment for updated attachments")
    delete assignment.attachmentIndices
    delete assignment.attachmentSourceMessageId
    Object.assign(assignment, selectAssignmentAttachments(source, selection.attachmentIndices))
  }
  const retired = new Set<string>()
  for (const edit of action.retiredConstraints ?? []) {
    if (!obj.sharedConstraints.includes(edit.constraint) || !source.text.includes(edit.instruction) || !edit.instruction.includes(edit.constraint)) {
      throw new Error("Only an existing constraint explicitly removed in this user message can be retired")
    }
    retired.add(edit.constraint)
  }
  obj.criteriaVersion++
  obj.criteria = action.criteria
  obj.sharedConstraints = [...new Set([...obj.sharedConstraints.filter(c => !retired.has(c)), ...action.sharedConstraints])]
  obj.state = "working"
  delete obj.decisionId
  parent.latestAcceptance = action.criteria
  parent.status = "working"
  for (const a of obj.assignments) if (a.state !== "stopped") clearAttempt(a)
  return parent as ObjectiveOwner
}

function prerequisites(obj: WorkspaceObjective, a: ObjectiveAssignment) {
  return a.dependsOn.map(key => obj.assignments.find(other => other.key === key)!)
}

function reportPrompt(obj: WorkspaceObjective, a: ObjectiveAssignment) {
  const deps = prerequisites(obj, a)
  const parts = [
    "Assignment: " + a.title, a.scope, "Shared acceptance criteria:\n" + obj.criteria, assignmentConstraintsPrompt(obj.sharedConstraints, obj.criteriaVersion),
    a.reason && "Findings to address:\n" + a.reason,
    deps.length && "Prerequisite evidence:\n" + JSON.stringify(deps.map(dep => ({ assignment: dep.title, sessionId: dep.sessionId, evidence: dep.evidence }))),
    a.role === "verify" ? "Independently inspect the exact artifact revision supplied by the implementer, using its commit or artifact reference. Report verified or rejected with findings; if the revision is inaccessible, explain the blocker." :
      "Return a specific retrievable artifact revision and evidence for your work.",
    'End your final answer with a fenced deskfleet-result JSON block containing {"verdict":"delivered|verified|rejected","artifact":"exact artifact revision","conclusion":"outcome or findings","references":["retrievable evidence"]}.',
  ]
  return parts.filter(Boolean).join("\n\n")
}

/** Create new commands only inside the transaction changing assignment eligibility. */
export function advanceObjective(state: SuperUserState, room: SuperRoom, parent: ObjectiveOwner, actor: AgentActor): DispatchIntent[] {
  const obj = parent.objective
  const blockedOnBranch = obj.state === "blocked" && !obj.decisionId
  if (parent.archiveState || obj.state !== "working" && !blockedOnBranch) return []
  const next: DispatchIntent[] = []
  for (const a of obj.assignments) {
    const ticket = room.tickets.find(t => t.id === a.ticketId)!
    if (ticket.sessionId) a.sessionId = ticket.sessionId
    if (a.state !== "waiting") continue
    const deps = prerequisites(obj, a)
    if (deps.some(d => d.state === "blocked" || d.state === "stopped")) {
      a.state = "blocked"
      a.reason = "Waiting for " + deps.filter(d => d.state === "blocked" || d.state === "stopped").map(d => d.title).join(", ")
      continue
    }
    if (deps.some(d => d.state !== "succeeded")) continue
    const readOnly = a.role === "verify"
    const attachmentKeys = a.attachmentSourceMessageId ? room.messages.find(m => m.id === a.attachmentSourceMessageId)?.attachmentKeys : undefined
    if (a.attachmentIndices?.length && !attachmentKeys?.length) throw new Error("Selected objective attachments unavailable")
    const intent: DispatchIntent = {
      ...(attachmentKeys?.length && { attachmentKeys, attachmentIndices: a.attachmentIndices }),
      id: randomUUID(), roomId: room.workspaceId, messageId: obj.sourceMessageId, ticketId: a.ticketId, actor,
      provider: ticket.provider, objectiveVersion: obj.criteriaVersion,
      workerSelection: effectiveWorkerSelection(room, ticket.provider, readOnly), ...(readOnly && { readOnly }),
      sessionId: ticket.sessionId, workspaceId: ticket.executionWorkspaceId, ...(a.baseBranch && { baseBranch: a.baseBranch }), prompt: reportPrompt(obj, a), operation: "submit",
      createId: randomUUID(), submitId: randomUUID(), phase: "planned",
    }
    a.state = "running"
    a.intentId = intent.id
    ticket.status = "queued"
    state.intents.push(intent)
    next.push(intent)
    note(room, a.title, { kind: "dispatch", ticketId: ticket.id, sessionId: ticket.sessionId, sourceMessageId: obj.sourceMessageId })
  }
  const required = obj.assignments.filter(a => a.required)
  const blocked = required.filter(a => a.state === "blocked" || a.state === "stopped")
  if (blocked.length) {
    obj.state = "blocked"; parent.status = "blocked"
    const reason = blocked.map(a => a.title + " — " + (a.reason ?? a.state)).join("\n")
    if (parent.summary !== reason) publish(room, parent, reason)
  } else if (required.every(a => a.state === "succeeded")) {
    obj.state = "awaiting_owner"; obj.decisionId = randomUUID()
    parent.status = "working"
  }
  return next
}

export function reviewOwnerEvidence(parent: ObjectiveOwner) {
  return { purpose: "objective_acceptance", objective: parent.title, criteria: parent.objective.criteria,
    criteriaVersion: parent.objective.criteriaVersion, sharedConstraints: parent.objective.sharedConstraints,
    assignments: parent.objective.assignments.map(a => ({ key: a.key, title: a.title, role: a.role, required: a.required, evidence: a.evidence })) }
}

export function applyOwnerDecision(room: SuperRoom, parent: ObjectiveOwner, decisionId: string, decision: OwnerDecision) {
  const obj = parent.objective
  if (parent.archiveState || obj.state !== "awaiting_owner" || obj.decisionId !== decisionId) return
  if (decision.disposition === "revise") {
    const a = obj.assignments.find(a => a.key === decision.assignmentKey && a.role !== "verify")
    if (!a) throw new Error("Select an implementation assignment for revision")
    repeatFrom(parent, a.key, decision.text)
    publish(room, parent, decision.text)
    return
  }
  obj.state = decision.disposition === "accept" ? "accepted" : "blocked"
  parent.status = obj.state === "accepted" ? undefined : "blocked"
  const evidence = obj.assignments.filter(a => a.evidence).map(a => a.title + " · " + a.evidence!.artifact + "\n" + a.evidence!.references.join("\n"))
  publish(room, parent, [decision.text, ...evidence].join("\n\n"))
}

function parseReport(text: string) {
  const match = /(?:^|\n)```deskfleet-result[\t ]*\r?\n([\s\S]*?)\r?\n```\s*$/u.exec(text.trim())
  if (!match) throw new Error("A specific artifact revision and evidence are required")
  return reportSchema.parse(JSON.parse(match[1]!))
}

export function observeObjectiveResult(state: SuperUserState, room: SuperRoom, ticket: StoredSuperTicket, snapshot: AgentSnapshot, original?: { messageId: string; text: string; error?: string }) {
  const parent = room.tickets.find(t => t.id === ticket.objectiveId) as ObjectiveOwner | undefined
  if (!parent?.objective) return
  const obj = parent.objective
  const a = obj.assignments.find(a => a.ticketId === ticket.id)
  if (!a) return
  for (const m of room.messages) {
    if (m.sessionId !== snapshot.session.id || !m.turnId || m.workerEvent !== "result" || m.objectiveAttempt) continue
    const t = snapshot.turns.find(t => t.id === m.turnId)
    const input = snapshot.inputs.find(i => i.id === t?.initialInputId || i.turnId === m.turnId)
    const origin = state.intents.find(i => i.ticketId === ticket.id && !!i.objectiveVersion && !!i.inputId && (i.inputId === t?.initialInputId || i.inputId === input?.id))
    if (origin?.objectiveVersion) m.objectiveAttempt = { id: origin.id, criteriaVersion: origin.objectiveVersion, assignmentKey: a.key }
  }
  if (parent.archiveState || a.state !== "running" || !a.intentId) return
  const intent = state.intents.find(i => i.id === a.intentId)
  if (!intent || intent.objectiveVersion !== obj.criteriaVersion || intent.stop || intent.phase === "withdrawn") return
  const inputId = intent.inputId
  if (!inputId) return
  const input = snapshot.inputs.find(i => i.id === inputId)
  const turn = snapshot.turns.find(t => t.initialInputId === inputId || t.id === input?.turnId)
  if (!turn || !["completed", "cancelled", "failed", "interrupted"].includes(turn.state)) return
  const result = room.messages.find(m => m.sessionId === snapshot.session.id && m.turnId === turn.id && m.workerEvent === "result")
  if (!result) return
  a.sessionId = snapshot.session.id
  try {
    if (turn.state !== "completed") throw new Error("Worker turn " + turn.state)
    if (original?.messageId === result.id && original.error) throw new Error(original.error)
    const report = parseReport(result.truncated ? (original?.messageId === result.id ? original.text : "") : result.text)
    const artifactSource = prerequisites(obj, a).find(dep => dep.role === "implement")
    if (a.role === "verify") {
      if (!artifactSource?.evidence || report.artifact !== artifactSource.evidence.artifact || report.verdict === "delivered") throw new Error("Verification must identify the exact delivered revision and verdict")
    } else if (report.verdict !== "delivered") throw new Error("Implementation must identify its delivered revision")
    const evidence: ObjectiveEvidence = { ...report, intentId: intent.id, criteriaVersion: obj.criteriaVersion,
      sessionId: snapshot.session.id, messageId: result.id }
    a.evidence = evidence
    if (report.verdict === "rejected" && artifactSource && (obj.state === "working" || obj.state === "blocked")) {
      publish(room, parent, a.title + " requested revision of " + report.artifact + "\n" + report.conclusion)
      repeatFrom(parent, artifactSource.key, report.conclusion + "\n" + report.references.join("\n"))
    } else {
      a.state = "succeeded"
    }
  } catch (error) {
    a.state = "blocked"
    a.reason = error instanceof Error ? error.message : "Missing worker evidence"
  }
  return true
}

export function objectiveDispatchFailed(room: SuperRoom, ticket: StoredSuperTicket, intent: DispatchIntent) {
  const parent = room.tickets.find(t => t.id === ticket.objectiveId) as ObjectiveOwner | undefined
  const a = parent?.objective?.assignments.find(a => a.intentId === intent.id && a.state === "running")
  if (!a || !parent || parent.objective.state !== "working") return
  a.state = "blocked"; a.reason = intent.error || "Worker dispatch failed"
}

/** Fence stopped branches before asynchronous cancellation or a late worker report. */
export function stopObjective(room: SuperRoom, sourceId: string, target?: string) {
  const parent = room.tickets.find(t => t.objective?.sourceMessageId === sourceId) as ObjectiveOwner | undefined
  if (!parent?.objective || parent.archiveState) return undefined
  const obj = parent.objective
  const all = !target || target === parent.id
  const branches = obj.assignments.filter(a => all || a.ticketId === target)
  if (!branches.length) return undefined
  const stoppedIntentIds = () => branches.flatMap(a => a.state === "stopped" && a.intentId ? [a.intentId] : [])
  // The objective fence can outlive an unconfirmed native cancellation.
  if (obj.state === "stopped" || (!all && branches.every(a => a.state === "stopped"))) return stoppedIntentIds()
  for (const a of branches) {
    if (a.state === "succeeded") continue
    a.state = "stopped"; a.reason = "Stopped by the user"
    const branch = room.tickets.find(t => t.id === a.ticketId)
    if (branch) branch.status = "stopped"
  }
  for (const a of obj.assignments) {
    const dep = prerequisites(obj, a).find(p => p.state === "stopped" || p.state === "blocked")
    if (a.state === "waiting" && dep) { a.state = "blocked"; a.reason = "Waiting for " + dep.title }
  }
  if (obj.state === "accepted") return stoppedIntentIds()
  if (all) {
    obj.state = "stopped"; parent.status = "stopped"
    publish(room, parent, "Objective stopped. Unfinished assignments will not advance.")
  } else {
    const blocked = obj.assignments.filter(a => a.required && (a.state === "stopped" || a.state === "blocked"))
    if (blocked.length) {
      obj.state = "blocked"; parent.status = "blocked"
      publish(room, parent, blocked.map(a => a.title + " — " + (a.reason ?? a.state)).join("\n"))
    }
  }
  return stoppedIntentIds()
}

export function continueObjectiveAssignment(room: SuperRoom, child: StoredSuperTicket, prompt: string, resumeStopped?: boolean) {
  const parent = room.tickets.find(t => t.id === child.objectiveId) as ObjectiveOwner | undefined
  if (!parent?.objective || parent.archiveState || parent.objective.state === "stopped") throw new Error("Select an active assignment")
  const assignment = parent.objective.assignments.find(a => a.ticketId === child.id)!
  if (prerequisites(parent.objective, assignment).some(a => a.state !== "succeeded")) throw new Error("This assignment is waiting for its prerequisite")
  if (assignment.state === "stopped" && !resumeStopped) throw new Error("Explicitly resume this stopped assignment before continuing")
  repeatFrom(parent, assignment.key, prompt, resumeStopped)
  return parent
}

/** A transport retry retains its attempt and resets dependants blocked solely by it. */
export function recoverObjectiveDispatch(room: SuperRoom, ticket: StoredSuperTicket, intent: DispatchIntent) {
  if (!ticket.objectiveId) return
  const parent = room.tickets.find(t => t.id === ticket.objectiveId)
  const obj = parent?.objective
  if (!parent || parent.archiveState || !obj || obj.state === "stopped" || obj.state === "accepted") return
  const a = obj.assignments.find(item => item.intentId === intent.id)
  if (!a || a.state !== "blocked" || intent.stop || intent.objectiveVersion !== obj.criteriaVersion) return
  a.state = "running"
  delete a.reason
  for (const dependant of obj.assignments) {
    if (dependant.state !== "blocked" || dependant.intentId) continue
    if (!prerequisites(obj, dependant).some(dep => dep.state === "blocked" || dep.state === "stopped")) clearAttempt(dependant)
  }
  if (!obj.assignments.some(item => item.required && (item.state === "blocked" || item.state === "stopped"))) {
    obj.state = "working"; parent.status = "working"
  }
}
