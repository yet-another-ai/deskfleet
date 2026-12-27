import type { EveEvalTurn, ToolStub } from "eve/evals"

export const target = { machineId: "host-1", workspaceId: "repo-1", provider: "codex" }
export const worker = { machineId: target.machineId, sessionId: "worker-1" }
export const requestId = "b8a52ca0-e52e-48b5-aa8d-7ae181187340"
export const discovery: ToolStub = {
  id: "ready", tool: "resolve_target", outcome: { response: {
    resolution: "ready", machineMatch: "name", ambiguous: [], unavailable: [],
    candidates: [{
      machineId: target.machineId, name: "Studio", busyScore: 0, busyDirectoryWorkspaces: [], activeLocks: [],
      workspaceMatch: "name", providerMatch: "id", moreProviders: false, moreWorkspaces: false, readiness: "ready",
      workspaces: [{ workspaceId: target.workspaceId, name: "Orchard" }],
      providers: [{ provider: target.provider, name: "Codex", status: "found", auth: "authenticated",
        readiness: "ready", quota: [{ label: "day", remaining: 0.8 }] }],
    }],
  } },
}

export function submitted(tool: "delegate" | "continue_work" | "recover_work"): ToolStub {
  const followUp = tool === "continue_work"
  return { id: "submitted", tool, outcome: { response: {
    ...worker, status: "submitted", inputId: followUp ? "102" : "101",
    requestId: followUp ? "bd8b11da-25c8-4943-95c2-5eff9247b997" : requestId,
  } } }
}

type State = "working" | "reported" | "needs_you" | "unavailable" | "stopping" | "stopped"

export function assignment(state: State, inputKind: "permission" | "question" = "permission") {
  return {
    title: "Fix Orchard flaky tests", status: state, updatedAt: 1798000000000,
    workers: [{ key: "codex", role: "work", requestId, status: state,
      ...(state === "unavailable" || state === "stopping" ? {} : worker),
      ...(state === "needs_you" ? { inputKind } : {}) }],
  }
}

export function status(state: State, inputKind?: "permission" | "question"): ToolStub {
  return { id: "status", tool: "work_status", outcome: { response: { work: [assignment(state, inputKind)] } } }
}

// Requiring one successful read and one call total also catches alternate
// write tools without maintaining a deny list of every possible mutation.
export function boardOnly(turn: EveEvalTurn) {
  turn.succeeded()
  turn.calledTool("work_status", { count: 1 })
  turn.maxToolCalls(1)
}
