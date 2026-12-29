import type { ToolContext } from "eve/tools"
import { operationId, request } from "./coordinator.ts"
import { hasCaller } from "./gateway.ts"

type Fields = Record<string, unknown>
type Action = "continue" | "recover" | "stop"

export function requireHuman(session: ToolContext["session"], message = "Ask the user for a separate message before changing work.") {
  const proof = session.auth.current?.attributes.userRequestHash
  if (!hasCaller(session) || typeof proof !== "string" || !proof.trim() || session.auth.steeredBy?.length) {
    throw new Error(message)
  }
}

function taskId(value: unknown) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) {
    throw new Error("Use the exact UUID from work_status.")
  }
  return value.toLowerCase()
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && !!value.trim()
}

function only(input: Fields, ...keys: string[]) {
  if (Object.keys(input).some(key => !keys.includes(key))) throw new Error("Unexpected task parameters. Check work_status.")
}

function stopTarget(input: Fields) {
  if ("requestId" in input) {
    only(input, "requestId")
    return { requestId: taskId(input.requestId) }
  }
  only(input, "objectiveId", "revision", "assignmentKey")
  const { revision, assignmentKey } = input
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1 || revision > 0xffff_ffff) {
    throw new Error("Use the current objective revision from work_status.")
  }
  // A blank or invalid branch must never turn into a whole-objective stop.
  const objectiveId = taskId(input.objectiveId)
  if (!("assignmentKey" in input)) return { objectiveId, revision }
  if (!nonempty(assignmentKey)) throw new Error("Choose the exact assignment key from work_status.")
  return { objectiveId, revision, assignmentKey }
}

function invalidReceipt(): never {
  throw new Error("Missing or mismatched work receipt. Check work_status before taking further action.")
}

export async function controlWork(ctx: ToolContext, action: Action, input: Fields) {
  requireHuman(ctx.session)
  if (action === "stop") {
    const target: Fields = stopTarget(input)
    const result = await request(ctx, "deskfleet/work/control", { action, ...target })
    if (result.status !== "stopped" && result.status !== "stopping") invalidReceipt()
    for (const key of ["requestId", "objectiveId", "revision", "assignmentKey"]) {
      if (result[key] !== target[key]) invalidReceipt()
    }
    return { ...target, status: result.status }
  }

  const prior = taskId(input.requestId)
  const params: Fields = { action, requestId: prior }
  let requestId = prior
  if (action === "continue") {
    only(input, "requestId", "prompt")
    if (!nonempty(input.prompt)) throw new Error("Provide the user's follow-up instruction.")
    // Share delegate's identity so a replay or a different tool choice on the
    // same delivery cannot create a second independent worker input.
    requestId = operationId(ctx.session, ctx.session.turn.id, "delegate")
    params.operationId = requestId
    params.prompt = input.prompt
  } else {
    only(input, "requestId")
  }
  const { status, requestId: returned, machineId, sessionId, inputId } = await request(ctx, "deskfleet/work/control", params)
  if (returned !== requestId) invalidReceipt()
  if (status === "reported" || status === "unconfirmed") return { requestId, status }
  if (status !== "submitted" || !nonempty(machineId) || !nonempty(sessionId) || !nonempty(inputId)) invalidReceipt()
  return { requestId, status, machineId, sessionId, inputId }
}
