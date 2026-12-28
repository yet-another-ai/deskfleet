import { app } from "electron"
import { isNetworkMetered } from "@deskfleet/native"
import type { AutoDownloadUpdatesState, UpdateInstallSource } from "@deskfleet/client/settings"
import type { UpdateState } from "@deskfleet/client/updates"
import { optional, peek, provide, type Container } from "injeca"
import { updatesChangedEvent, updatesEvents } from "../../shared/ipc-events.ts"
import { desktopLifecycleSystemKey } from "../sdk/system/index.ts"
import { handleApi, type MainIpcContext } from "./ipc.ts"
import { desktopPreferencesCoreKey, exitPromptCoreKey, mainIpcCoreKey, updatesCoreKey, type UpdateSettingsAdapter } from "./keys.ts"
import { refreshLaunchAtStartup } from "./launch-at-startup.ts"
import type { DesktopPreferencesStore, UpdatePreferences } from "./preferences-store.ts"
import { UpdateController, type UpdateDriver } from "./update-controller.ts"
import { formatUpdateErrorMessage } from "./update-error.ts"

export function createUpdateSettings(
  preferences: DesktopPreferencesStore,
  onChange: (state: AutoDownloadUpdatesState) => void = () => {},
  installSource: UpdateInstallSource = "desktop_installer",
): UpdateSettingsAdapter {
  const save = (patch: Partial<UpdatePreferences>): AutoDownloadUpdatesState => {
    const state: AutoDownloadUpdatesState = { ...preferences.set("updates", { ...preferences.get("updates"), ...patch }), installSource }
    onChange(state)
    return state
  }
  return {
    get: () => ({ ...preferences.get("updates"), installSource }),
    setEnabled: enabled => save({ enabled }),
    setPauseOnMetered: pauseOnMetered => save({ pauseOnMetered }),
    setInstallOnQuit: installOnQuit => save({ installOnQuit }),
  }
}

export function publishUpdateState(state: UpdateState, ctx: MainIpcContext): void {
  void ctx.emit(updatesChangedEvent, state)
}

async function sanitizeUpdateError<T>(fn: () => T | Promise<T>): Promise<T> {
  try { return await fn() }
  catch (error) { throw new Error(formatUpdateErrorMessage(error)) }
}

function bindUpdateIpc(controller: UpdateController, ctx: MainIpcContext): () => void {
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

export function provideUpdates(
  container: Container,
  options: { beforeInstall?: () => Promise<void>; onStateChange?: (state: UpdateState) => void } = {},
) {
  const updates = provide(container, updatesCoreKey, {
    dependsOn: { ctx: mainIpcCoreKey, lifecycle: desktopLifecycleSystemKey, preferences: optional(desktopPreferencesCoreKey) },
    async build({ dependsOn }) {
      const installSource = resolveDesktopInstallSource()
      let driver: UpdateDriver | null = null
      if (installSource === "desktop_installer") {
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
            dependsOn.lifecycle.setInstallingUpdate(true)
            try { updater.install(error => { dependsOn.lifecycle.setInstallingUpdate(false); failed(error) }, silent) }
            catch (error) { dependsOn.lifecycle.setInstallingUpdate(false); throw error }
          },
        }
      }
      const controller = new UpdateController(
        driver, state => { publishUpdateState(state, dependsOn.ctx); options.onStateChange?.(state) },
        options.beforeInstall ?? (() => Promise.resolve()), app.getVersion(), true, isNetworkMetered,
      )
      controller.setConfirmInstall(() => {
        const p = peek(container, exitPromptCoreKey)
        return p.kind === "resolved" ? p.value.confirmOrPrompt("restart") : Promise.resolve(true)
      })
      const settings = dependsOn.preferences
        ? createUpdateSettings(dependsOn.preferences.value, s => controller.setDownloadPreferences(s.enabled, s.pauseOnMetered, s.installOnQuit), installSource)
        : undefined
      if (settings) {
        try {
          const initial = settings.get()
          controller.setDownloadPreferences(initial.enabled, initial.pauseOnMetered, initial.installOnQuit)
        } catch (error) { console.error(error) }
      }
      return { controller, settings }
    },
  })
  const ipc = provide(container, "deskfleet:desktop-main:core:updates-ipc", {
    dependsOn: { updates, ctx: mainIpcCoreKey },
    build({ dependsOn, effect }) { effect(() => bindUpdateIpc(dependsOn.updates.controller, dependsOn.ctx)) },
  })
  return { updates, ipc }
}
