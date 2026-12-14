import { app } from "electron"
import { isNetworkMetered } from "@deskfleet/native"
import type { UpdateInstallSource } from "@deskfleet/client/settings"
import type { UpdateState } from "@deskfleet/client/updates"
import { updatesChangedEvent, updatesEvents } from "../../shared/ipc-events.ts"
import { handleApi, type MainIpcContext } from "./ipc.ts"
import { refreshLaunchAtStartup } from "./launch-at-startup.ts"
import type { BackgroundLifecycle } from "./lifecycle.ts"
import { UpdateController, type UpdateDriver } from "./update-controller.ts"
import { formatUpdateErrorMessage } from "./update-error.ts"

export function publishUpdateState(state: UpdateState, ctx: MainIpcContext): void {
  void ctx.emit(updatesChangedEvent, state)
}

async function sanitizeUpdateError<T>(fn: () => T | Promise<T>): Promise<T> {
  try { return await fn() }
  catch (error) { throw new Error(formatUpdateErrorMessage(error)) }
}

export function installUpdateIpc(controller: UpdateController, ctx: MainIpcContext): () => void {
  return handleApi(ctx, updatesEvents, {
    get: () => sanitizeUpdateError(() => controller.get()),
    check: () => sanitizeUpdateError(async () => { await controller.check(); return controller.get() }),
    install: () => sanitizeUpdateError(() => controller.install()),
  })
}

function nixManagedDarwinInstall(): boolean {
  if (process.platform !== "darwin") return false
  const executable = app.getPath("exe")
  return executable.startsWith("/nix/store/") || executable.includes("/Applications/Nix Apps/")
}

export function resolveDesktopInstallSource(): Extract<UpdateInstallSource, "desktop_installer" | "package_manager" | "development"> {
  if (!app.isPackaged) return "development"
  if (nixManagedDarwinInstall()) return "package_manager"
  if (process.platform === "linux" && !process.env.APPIMAGE) return "package_manager"
  return "desktop_installer"
}

export async function openUpdates(
  lifecycle: BackgroundLifecycle,
  beforeInstall: () => Promise<void>,
  onStateChange: ((state: UpdateState) => void) | undefined,
  ctx: MainIpcContext,
  confirmInstall?: () => Promise<boolean>,
): Promise<{ controller: UpdateController; dispose: () => void }> {
  const enabled = resolveDesktopInstallSource() === "desktop_installer"
  let driver: UpdateDriver | null = null
  if (enabled) {
    const { default: module } = await import("electron-updater")
    const rawUpdater = process.platform === "linux"
      ? new (await import("./appimage-updater.ts")).RestartingAppImageUpdater()
      : module.autoUpdater
    if (process.platform === "linux") {
      rawUpdater.on("appimage-filename-updated", (destination: string) => {
        try { refreshLaunchAtStartup(destination) } catch (error) { console.error("Could not refresh launch at startup", error) }
      })
    }
    const { electronUpdateDriver } = await import("./electron-update-driver.ts")
    const updater = electronUpdateDriver(rawUpdater)
    driver = {
      ...updater,
      install(failed, silent) {
        lifecycle.setInstallingUpdate(true)
        try { updater.install(error => { lifecycle.setInstallingUpdate(false); failed(error) }, silent) }
        catch (error) { lifecycle.setInstallingUpdate(false); throw error }
      },
    }
  }
  const controller = new UpdateController(driver, state => { publishUpdateState(state, ctx); onStateChange?.(state) }, beforeInstall, app.getVersion(), true, isNetworkMetered)
  if (confirmInstall) controller.setConfirmInstall(confirmInstall)
  const dispose = installUpdateIpc(controller, ctx)
  return { controller, dispose }
}

export async function installUpdates(
  lifecycle: BackgroundLifecycle,
  beforeInstall: () => Promise<void>,
  onStateChange: ((state: UpdateState) => void) | undefined,
  ctx: MainIpcContext,
  confirmInstall?: () => Promise<boolean>,
): Promise<UpdateController> {
  return (await openUpdates(lifecycle, beforeInstall, onStateChange, ctx, confirmInstall)).controller
}
