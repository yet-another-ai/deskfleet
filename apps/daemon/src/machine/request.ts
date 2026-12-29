import type { MachineMethods } from "@deskfleet/protocol/control"
import { resourceId, validateCatalogParams } from "@deskfleet/protocol/catalog"
import { validateProviderParams } from "@deskfleet/protocol/provider"
import { object, sessionId, uint } from "../control/validation.ts"

type MachineRequest = {
  [M in keyof MachineMethods]: { method: M; params: MachineMethods[M]["params"] }
}[keyof MachineMethods]

const ANDROID_EMULATOR_ACTIONS = new Set(["back", "home", "recents", "power", "rotate"])

function androidEmulatorId(value: unknown): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.-]{1,256}$/u.test(value)) {
    throw new Error("Invalid Android emulator ID")
  }
}

export function parseMachineRequest(method: string, value: unknown): MachineRequest {
  const params = object(value)
  if (validateProviderParams(method, params)) return { method, params } as MachineRequest
  switch (method) {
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
      if (params.preview !== undefined && typeof params.preview !== "boolean") throw new Error("Invalid desktop preview flag")
      break
    case "androidEmulatorList":
    case "systemStatus":
    case "terminalList":
      break
    case "androidEmulatorStart":
    case "androidEmulatorStop":
      androidEmulatorId(params.id)
      break
    case "androidEmulatorAction":
      androidEmulatorId(params.id)
      if (typeof params.action !== "string" || !ANDROID_EMULATOR_ACTIONS.has(params.action)) {
        throw new Error("Invalid Android emulator action")
      }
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
