import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { app } from "electron"
import type { WindowsDesktopServiceState } from "@deskfleet/client/windows-desktop-service"
import { windowsDesktopServiceChangedEvent, windowsDesktopServiceEvents } from "../../shared/ipc-events.ts"
import { handleApi, type MainIpcContext } from "./ipc.ts"
import { WindowsDesktopServiceController } from "./windows-desktop-service-controller.ts"

const execute = promisify(execFile)

export function publishWindowsDesktopServiceState(
  state: WindowsDesktopServiceState,
  ctx: MainIpcContext,
): void {
  void ctx.emit(windowsDesktopServiceChangedEvent, state)
}

export function installWindowsDesktopServiceIpc(controller: WindowsDesktopServiceController, ctx: MainIpcContext): () => void {
  return handleApi(ctx, windowsDesktopServiceEvents, {
    get: () => controller.get(),
    update: () => controller.update(),
    setEnabled: enabled => {
      if (typeof enabled !== "boolean") throw new Error("Windows desktop service setting must be a boolean")
      return controller.setEnabled(enabled)
    },
  })
}

export function openWindowsDesktopService(
  ctx: MainIpcContext,
): { controller: WindowsDesktopServiceController; dispose: () => void } | undefined {
  if (process.platform !== "win32") return
  const executable = app.isPackaged
    ? join(process.resourcesPath, "windows", "deskfleet-desktop-service.exe")
    : join(import.meta.dirname, "../windows/deskfleet-desktop-service.exe")
  const controller = new WindowsDesktopServiceController(existsSync(executable), async command => {
    const { stdout } = await execute(executable, [command], {
      windowsHide: true, maxBuffer: 64 * 1024,
      ...(command === "status" ? { timeout: 10_000 } : {}),
      ...(command === "maintenance-update" ? { timeout: 90_000 } : {}),
    })
    return stdout
  }, state => publishWindowsDesktopServiceState(state, ctx))
  const dispose = installWindowsDesktopServiceIpc(controller, ctx)
  return { controller, dispose }
}

export function installWindowsDesktopService(ctx: MainIpcContext): WindowsDesktopServiceController | undefined {
  return openWindowsDesktopService(ctx)?.controller
}
