import type { ToolStub } from "eve/evals"

export const target = { machineId: "host-1", workspaceId: "repo-1", provider: "codex" }
export const worker = { machineId: target.machineId, sessionId: "worker-1" }
export const discovery: ToolStub = {
  id: "ready", tool: "resolve_target", outcome: { response: { unavailable: [], candidates: [{
    machineId: target.machineId, name: "Studio", busyScore: 0, busyDirectoryWorkspaces: [], activeLocks: [],
    workspaces: [{ workspaceId: target.workspaceId, name: "Orchard" }],
    providers: [{ provider: target.provider, name: "Codex", status: "found", auth: "authenticated", quota: null }],
  }] } },
}
export const submitted: ToolStub = {
  id: "submitted", tool: "delegate",
  outcome: { response: { ...worker, status: "submitted", requestId: "b8a52ca0-e52e-48b5-aa8d-7ae181187340" } },
}

export function status(state: string): ToolStub {
  return { id: "status", tool: "work_status", outcome: { response: { work: [{
    title: "Fix Orchard flaky tests", status: state,
    workers: [{ ...worker, role: "work", key: "orchard", status: state }],
  }] } } }
}
