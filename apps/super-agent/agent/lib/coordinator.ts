import { createHash } from "node:crypto"
import { gateway } from "./gateway.ts"

type Session = Parameters<typeof gateway>[1]
type Context = { session: Session; abortSignal: AbortSignal }
type Payload = Record<string, unknown>
export type Invoke = (name: string, args: Payload) => Promise<unknown>
export const id = { type: "string", minLength: 1 } as const
export const uuid = { ...id, format: "uuid" } as const

export function object(value: unknown): Payload {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Malformed DeskFleet response")
  return value as Payload
}
export function rows(value: unknown) {
  if (!Array.isArray(value)) throw new Error("Expected a DeskFleet list")
  return value.map(object)
}

export async function request(ctx: Context, method: string, params: Payload) {
  const response = object(await gateway("/api/super-agent/mcp", ctx.session, {
    jsonrpc: "2.0", id: 1, method, params,
  }, ctx.abortSignal))
  if (response.error) throw new Error(String(object(response.error).message))
  return object(response.result)
}

/** Use the same authorized endpoint and target checks as the searchable MCP catalog. */
export function tools(ctx: Context): Invoke {
  return async (name, args) => {
    const result = await request(ctx, "tools/call", { name, arguments: args })
    const text = rows(result.content)[0]?.text
    if (typeof text !== "string") throw new Error("Missing DeskFleet tool response")
    if (result.isError) throw new Error(text.slice(0, 800))
    return JSON.parse(text)
  }
}

export async function readWork(ctx: Context) {
  return rows((await request(ctx, "deskfleet/work", {})).work)
}

// One simple assignment or schedule per delivery. A workflow replay and a second
// attempt after a lost response must agree on the ID even if Eve changes callId.
export function operationId(session: Session, turnId: string, kind: string): string {
  const caller = session.auth.current
  const key = JSON.stringify([kind, session.id, caller?.principalId, caller?.attributes.userRequestKey || turnId])
  const data = createHash("sha256").update(key).digest()
  data[6] = (data[6]! & 15) | 128
  data[8] = (data[8]! & 63) | 128
  return [data.subarray(0, 4), data.subarray(4, 6), data.subarray(6, 8), data.subarray(8, 10), data.subarray(10, 16)]
    .map(bytes => bytes.toString("hex")).join("-")
}

export async function delegate(invoke: Invoke, input: Payload, requestId: string) {
  const { machineId, prompt, sessionId, workspaceId, provider, context, baseBranch } = input
  if (sessionId && (workspaceId || provider || context || baseBranch)) throw new Error("Continue with only machineId, sessionId and prompt")
  if (!sessionId && (!workspaceId || !provider)) throw new Error("Choose a Workspace and provider for a new Session")
  if (baseBranch && context === "directory") throw new Error("A base branch requires a worktree")
  const result = object(await invoke(sessionId ? "deskfleet_remote_session_send" : "deskfleet_remote_session_create",
    sessionId ? { requestId, machineId, sessionId, prompt }
      : { requestId, machineId, workspaceId, provider, prompt, context: context ?? "worktree", ...(baseBranch ? { baseBranch } : {}) }))
  const receipt = result.delegationReceipt ? object(result.delegationReceipt) : result
  const worker = receipt.sessionId ?? (result.session && object(result.session).id) ?? sessionId
  if (typeof worker !== "string" || !worker || (sessionId && worker !== sessionId)) {
    throw new Error("Missing or mismatched worker ID. Check work_status before retrying.")
  }
  return { requestId, machineId, sessionId: worker, status: "submitted",
    ...(typeof receipt.inputId === "string" && { inputId: receipt.inputId }) }
}

export function delegateWithReview(invoke: Invoke, objectiveId: string, input: Payload) {
  const { machineId, workspaceId, provider, reviewProvider, prompt, criteria, sharedConstraints, baseBranch } = input
  const target = { machineId, workspaceId, provider, context: "worktree", required: true, ...(baseBranch ? { baseBranch } : {}) }
  return advance(invoke, objectiveId, {
    criteria, sharedConstraints,
    assignments: [
      { ...target, key: "implement", role: "implement", scope: prompt, dependsOn: [] },
      { ...target, provider: reviewProvider ?? provider, key: "review", role: "verify", dependsOn: ["implement"],
        scope: "Independently inspect and test the exact artifact against the criteria. Report any missing evidence or failed checks. Do not edit the implementation." },
    ],
  })
}

/** Keep frozen command arguments off the model's round trip. Only the server may dispatch them. */
export async function advance(invoke: Invoke, objectiveId: string, create?: Payload) {
  const objective = (args: Payload) => invoke("deskfleet_team_objective", { objectiveId, ...args }).then(object)
  const plan = await objective(create ? { ...create, action: "create" } : { action: "advance" })
  if (plan.status !== "working") return plan
  const receipts = await Promise.all(rows(plan.commands).map(async command => {
    const requestId = object(command.arguments).requestId
    if (!requestId) throw new Error("Missing authorized command ID")
    try {
      const { machineId, sessionId, status } = await objective({ action: "dispatch", requestId })
      if (!machineId || !sessionId || (status !== "dispatched" && status !== "reported")) {
        throw new Error("Incomplete assignment receipt")
      }
      return { requestId, machineId, sessionId, assignment: command.assignment, status }
    } catch (error) {
      return { requestId, assignment: command.assignment, status: "unconfirmed",
        error: error instanceof Error ? error.message.slice(0, 400) : "Delivery failed" }
    }
  }))
  return { objectiveId, status: plan.status, revision: plan.revision, receipts }
}
