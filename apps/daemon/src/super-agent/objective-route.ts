import type { ObjectiveAssignmentPlan } from "@deskfleet/protocol/super-agent"
import { z } from "zod"
import { validateSharedConstraints } from "./assignment-context.ts"

const key = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
const field = z.string().trim().min(1).max(6000)
const attachmentIndices = z.array(z.number().int().nonnegative()).max(64)
const assignment = z.object({
  key, role: z.enum(["implement", "verify", "work"]), title: field, scope: field,
  attachmentIndices: attachmentIndices.optional(), provider: field.optional(), baseBranch: field.optional(), dependsOn: z.array(key).max(12), required: z.boolean(),
})
export interface ObjectiveRoute {
  kind: "objective"
  title: string
  criteria: string
  sharedConstraints: string[]
  assignments: ObjectiveAssignmentPlan[]
}
export interface ObjectiveRevision {
  retiredConstraints?: { constraint: string; instruction: string }[]
  assignmentAttachments?: { key: string; attachmentIndices: number[] }[]
  kind: "revise_objective"
  ticketId: string
  criteria: string
  sharedConstraints: string[]
}

export function parseObjectiveRoute(obj: Record<string, unknown>, userText: string, providers: readonly { id: string }[]): ObjectiveRoute {
  const assignments = z.array(assignment).min(2).max(12).parse(obj.assignments)
  const keys = new Set<string>()
  for (const item of assignments) {
    if (keys.has(item.key) || item.dependsOn.some(dep => !keys.has(dep)) || new Set(item.dependsOn).size !== item.dependsOn.length) {
      throw new Error("Use unique assignment keys and list prerequisites before their dependants.")
    }
    if (item.provider && !providers.some(provider => provider.id === item.provider)) throw new Error("Unknown assignment provider")
    if (item.role === "verify" && assignments.filter(prior => item.dependsOn.includes(prior.key) && prior.role === "implement").length !== 1) {
      throw new Error("An independent verification must identify one implementation prerequisite.")
    }
    keys.add(item.key)
  }
  if (!assignments.some(item => item.required)) throw new Error("Specify at least one required outcome")
  return { kind: "objective", title: field.parse(obj.title), criteria: field.parse(obj.criteria),
    sharedConstraints: validateSharedConstraints(obj.sharedConstraints, userText), assignments }
}

export function parseObjectiveRevision(obj: Record<string, unknown>, userText: string, ticketId?: string): ObjectiveRevision {
  if (!ticketId) throw new Error("Select the objective to revise")
  const assignmentAttachments = z.array(z.object({ key, attachmentIndices })).max(12).optional().parse(obj.assignmentAttachments)
  const retiredConstraints = z.array(z.object({ constraint: field, instruction: field })).max(32).optional().parse(obj.retiredConstraints)
  for (const edit of retiredConstraints ?? []) {
    if (!userText.includes(edit.instruction) || !edit.instruction.includes(edit.constraint)) throw new Error("Quote the user's explicit instruction to remove or replace the original constraint")
  }
  return { kind: "revise_objective", ticketId, retiredConstraints, assignmentAttachments, criteria: field.parse(obj.criteria), sharedConstraints: validateSharedConstraints(obj.sharedConstraints, userText) }
}
