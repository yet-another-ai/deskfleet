import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { app } from "electron"
import type { WindowsDesktopServiceState } from "@deskfleet/client/windows-desktop-service"
import { provide, type Container } from "injeca"
import { windowsDesktopServiceChangedEvent, windowsDesktopServiceEvents } from "../../shared/ipc-events.ts"
import { handleApi, type MainIpcContext } from "./ipc.ts"
import { mainIpcCoreKey, windowsDesktopServiceCoreKey } from "./keys.ts"
import { WindowsDesktopServiceController } from "./windows-desktop-service-controller.ts"

const execute = promisify(execFile)

export function publishWindowsDesktopServiceState(
  state: WindowsDesktopServiceState,
  ctx: MainIpcContext,
): void {
  void ctx.emit(windowsDesktopServiceChangedEvent, state)
}

export function provideWindowsDesktopService(container: Container, platform: NodeJS.Platform = process.platform) {
  const controller = provide(container, windowsDesktopServiceCoreKey, {
    dependsOn: { ctx: mainIpcCoreKey },
    build({ dependsOn }) {
      if (platform !== "win32") return undefined
      const executable = app.isPackaged
        ? join(process.resourcesPath, "windows", "deskfleet-desktop-service.exe")
        : join(import.meta.dirname, "../windows/deskfleet-desktop-service.exe")
      const ctrl = new WindowsDesktopServiceController(existsSync(executable), async command => {
        const { stdout } = await execute(executable, [command], {
          windowsHide: true, maxBuffer: 64 * 1024,
          ...(command === "status" ? { timeout: 10_000 } : {}),
          ...(command === "maintenance-update" ? { timeout: 90_000 } : {}),
        })
        return stdout
      }, state => publishWindowsDesktopServiceState(state, dependsOn.ctx))
      void ctrl.reconcileOnStartup().catch(error => console.warn("Windows desktop service maintenance update failed", error))
      return ctrl
    },
  })
  const ipc = provide(container, "deskfleet:desktop-main:core:windows-desktop-service-ipc", {
    dependsOn: { controller, ctx: mainIpcCoreKey },
    build({ dependsOn: { controller: ctrl, ctx }, effect }) {
      if (!ctrl) return
      effect(() => handleApi(ctx, windowsDesktopServiceEvents, {
        get: () => ctrl.get(),
        update: () => ctrl.update(),
        setEnabled: enabled => {
          if (typeof enabled !== "boolean") throw new Error("Windows desktop service setting must be a boolean")
          return ctrl.setEnabled(enabled)
        },
      }))
    },
  })
  return { controller, ipc }
}
