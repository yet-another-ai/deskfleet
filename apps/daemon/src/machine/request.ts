import type { MachineMethods } from "@deskfleet/protocol/control"
import { resourceId, validateCatalogParams } from "@deskfleet/protocol/catalog"
import { validateProviderParams } from "@deskfleet/protocol/provider"
import { object, sessionId, uint } from "../control/validation.ts"

type MachineRequest = {
  [M in keyof MachineMethods]: { method: M; params: MachineMethods[M]["params"] }
}[keyof MachineMethods]

export function parseMachineRequest(method: string, value: unknown): MachineRequest {
  const params = object(value)
  switch (method) {
    case "providerList":
    case "providerCreate":
    case "providerUpdate":
    case "providerRemove":
    case "providerTest":
    case "providerProbe":
    case "providerDiscoverWorkspaces":
    case "providerDiscoverMcpServers":
    case "providerInstall":
    case "providerLogin":
      validateProviderParams(method, params)
      break
    case "directoryList":
      if (params.path !== undefined && (typeof params.path !== "string" || !params.path || params.path.includes("\0") || params.path.length > 4096)) {
        throw new Error("Invalid directory path")
      }
      break
    case "catalogList":
    case "workspaceCreate":
    case "workspaceUpdate":
    case "workspaceDelete":
      validateCatalogParams(method, params)
      break
    case "capabilities":
    case "systemStatus":
    case "terminalList":
      break
    case "terminalDial":
      sessionId(params.terminalId)
      if (params.mode === "resume") break
      if (params.mode !== "create") throw new Error("Invalid terminal dial mode")
      for (const key of ["cols", "rows"]) {
        uint(params[key], `terminal ${key}`, true)
        if ((params[key] as number) > 1000) throw new Error(`Invalid terminal ${key}`)
      }
      if (params.cwd !== undefined && (typeof params.cwd !== "string" || params.cwd.length > 4096)) throw new Error("Invalid terminal working directory")
      if (params.worktreeId !== undefined) resourceId(params.worktreeId)
      break
    case "terminalHangup":
      sessionId(params.terminalId)
      break
    default:
      throw new Error("This operation is unavailable through machine management")
  }
  return { method, params } as MachineRequest
}
