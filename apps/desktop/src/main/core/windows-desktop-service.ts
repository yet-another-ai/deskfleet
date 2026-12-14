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

export function provideWindowsDesktopService(
  container: Container,
  options: { platform?: NodeJS.Platform; controller?: WindowsDesktopServiceController; reconcile?: boolean } = {},
): void {
  provide(container, windowsDesktopServiceCoreKey, {
    dependsOn: { ctx: mainIpcCoreKey },
    build({ dependsOn, effect }) {
      const controller = options.controller ?? (() => {
        if ((options.platform ?? process.platform) !== "win32") return undefined
        const executable = app.isPackaged
          ? join(process.resourcesPath, "windows", "deskfleet-desktop-service.exe")
          : join(import.meta.dirname, "../windows/deskfleet-desktop-service.exe")
        return new WindowsDesktopServiceController(existsSync(executable), async command => {
          const { stdout } = await execute(executable, [command], {
            windowsHide: true, maxBuffer: 64 * 1024,
            ...(command === "status" ? { timeout: 10_000 } : {}),
            ...(command === "maintenance-update" ? { timeout: 90_000 } : {}),
          })
          return stdout
        }, state => publishWindowsDesktopServiceState(state, dependsOn.ctx))
      })()
      if (!controller) return undefined
      effect(() => handleApi(dependsOn.ctx, windowsDesktopServiceEvents, {
        get: () => controller.get(),
        update: () => controller.update(),
        setEnabled: enabled => {
          if (typeof enabled !== "boolean") throw new Error("Windows desktop service setting must be a boolean")
          return controller.setEnabled(enabled)
        },
      }))
      if (options.reconcile !== false) {
        void controller.reconcileOnStartup().catch(error => {
          console.warn("Windows desktop service maintenance update failed", error)
        })
      }
      return controller
    },
  })
}
