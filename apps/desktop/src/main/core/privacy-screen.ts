import { lockScreen as lockNativeScreen } from "@deskfleet/native"
import { BrowserWindow, globalShortcut, powerMonitor, screen, type Rectangle } from "electron"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { PrivacyScreenState } from "@deskfleet/client/settings"
import { t } from "./i18n.ts"

/** Native title used by macOS ScreenCaptureKit exclusion and BrowserWindow identity. */
export const PRIVACY_SCREEN_WINDOW_TITLE = "DeskFleet Privacy Screen"

/**
 * Privacy-screen covers need OS capture exclusion. Windows uses
 * `WDA_EXCLUDEFROMCAPTURE`; macOS filters by {@link PRIVACY_SCREEN_WINDOW_TITLE}.
 * Linux X11/Wayland capture has no compositor-level exclusion for Electron's
 * `setContentProtection`, so enabling covers would black out remote viewers.
 */
export function privacyScreenSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "win32"
}

export interface PrivacyScreenDisplay extends Rectangle {
  id: number
}

export interface PrivacyScreenWindow {
  isDestroyed(): boolean
  setBounds(bounds: Rectangle): void
  showInactive(): void
  destroy(): void
  onClosed(listener: () => void): void
}

/** Platform window host, injectable so controller tests do not create real windows. */
export interface PrivacyScreenHost {
  /** Human-readable local shortcut that stops remote control and locks this computer. */
  readonly emergencyShortcutLabel: string
  displays(): PrivacyScreenDisplay[]
  createWindow(display: PrivacyScreenDisplay, page: string): PrivacyScreenWindow
  onDisplaysChanged(listener: () => void): () => void
  /** Register the local emergency shortcut while covers are visible; returns an unregister callback. */
  registerEmergencyShortcut(listener: () => void): () => void
  /** Lock the local interactive OS session. */
  lockScreen(): Promise<void>
  /** Observe local OS screen lock/unlock changes; returns an unsubscribe callback. */
  onScreenLockChanged(listener: (locked: boolean) => void): () => void
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;")
}

/** Static capture-safe cover page shown on every local display during a remote desktop session. */
export function privacyScreenDocument(emergencyShortcut: string): string {
  const title = escapeHtml(t("privacyScreen.coveredTitle"))
  const description = escapeHtml(t("privacyScreen.coveredDescription"))
  const emergencyHint = escapeHtml(t("privacyScreen.emergencyHint", { shortcut: emergencyShortcut }))
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${PRIVACY_SCREEN_WINDOW_TITLE}</title>
<style>
:root { color-scheme: dark }
html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #000 }
body { display: grid; place-items: center; color: rgba(255, 255, 255, 0.68); font: menu; text-align: center }
main { display: flex; flex-direction: column; align-items: center; gap: 10px; max-width: 34rem; padding: 2rem }
.brand { display: inline-flex; align-items: center; gap: 8px; margin-bottom: 18px; font-size: 14px; font-weight: 600; letter-spacing: 0.04em; color: rgba(255, 255, 255, 0.86) }
.brand-mark { display: inline-grid; place-items: center; width: 24px; height: 24px; border-radius: 7px; background: rgba(255, 255, 255, 0.14); font-size: 13px; font-weight: 700; letter-spacing: 0 }
.lock { width: 42px; height: 42px; border: 2px solid currentColor; border-radius: 12px; opacity: 0.55 }
h1 { margin: 0; font-size: 16px; font-weight: 500; letter-spacing: 0.01em; color: rgba(255, 255, 255, 0.9) }
p { margin: 0; font-size: 13px; line-height: 1.6; opacity: 0.8 }
.hint { margin-top: 8px; padding: 6px 12px; border: 1px solid rgba(255, 255, 255, 0.16); border-radius: 999px; font-size: 12px; color: rgba(255, 255, 255, 0.78); background: rgba(255, 255, 255, 0.04) }
</style>
</head>
<body><main role="status"><div class="brand"><span class="brand-mark" aria-hidden="true">D</span><span>DeskFleet</span></div><div class="lock" aria-hidden="true"></div><h1>${title}</h1><p>${description}</p><p class="hint">${emergencyHint}</p></main></body>
</html>`
}

function displayBounds(display: PrivacyScreenDisplay): Rectangle {
  return { x: display.x, y: display.y, width: display.width, height: display.height }
}

/** Electron windows cover every display and rely on desktop capture exclusion or title filtering. */
export function createElectronPrivacyScreenHost(platform = process.platform): PrivacyScreenHost {
  const emergencyAccelerator = platform === "darwin" ? "Command+Alt+Shift+Escape" : "CommandOrControl+Alt+Shift+Escape"
  return {
    emergencyShortcutLabel: platform === "darwin" ? "⌘⌥⇧Esc" : "Ctrl+Alt+Shift+Esc",
    displays: () => screen.getAllDisplays().map(display => ({ id: display.id, ...display.bounds })),
    createWindow(display, page) {
      const window = new BrowserWindow({
        ...displayBounds(display),
        title: PRIVACY_SCREEN_WINDOW_TITLE,
        show: false,
        frame: false,
        transparent: false,
        backgroundColor: "#000000",
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        closable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        fullscreenable: false,
        enableLargerThanScreen: true,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          nodeIntegrationInWorker: false,
          nodeIntegrationInSubFrames: false,
          webSecurity: true,
          devTools: false,
        },
      })
      // Windows excludes the cover with WDA_EXCLUDEFROMCAPTURE. macOS capture
      // filters PRIVACY_SCREEN_WINDOW_TITLE (and refreshes SCContentFilter when
      // covers appear after stream start) because ScreenCaptureKit ignores sharingType.
      // Linux is unsupported: setContentProtection does not exclude X11/Wayland capture.
      window.setContentProtection(true)
      window.setAlwaysOnTop(true, "screen-saver")
      if (platform === "darwin" || platform === "linux") {
        window.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
          ...(platform === "darwin" ? { skipTransformProcessType: true } : {}),
        })
      }
      // Remote input is injected at OS coordinates and must still reach the desktop underneath.
      window.setIgnoreMouseEvents(true)
      window.setFocusable(false)
      window.setMenuBarVisibility(false)
      let ready = false
      let showRequested = false
      const present = () => {
        if (showRequested && ready && !window.isDestroyed()) window.showInactive()
      }
      window.once("ready-to-show", () => { ready = true; present() })
      void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).then(() => {
        if (window.isDestroyed()) return
        ready = true
        present()
      }).catch(error => {
        if (window.isDestroyed()) return
        ready = true
        present()
        console.error("Could not render privacy screen", error)
      })
      return {
        isDestroyed: () => window.isDestroyed(),
        setBounds: bounds => { if (!window.isDestroyed()) window.setBounds(bounds) },
        showInactive: () => { showRequested = true; present() },
        destroy: () => { if (!window.isDestroyed()) window.destroy() },
        onClosed: listener => { window.once("closed", listener) },
      }
    },
    onDisplaysChanged(listener) {
      screen.on("display-added", listener)
      screen.on("display-removed", listener)
      screen.on("display-metrics-changed", listener)
      return () => {
        screen.removeListener("display-added", listener)
        screen.removeListener("display-removed", listener)
        screen.removeListener("display-metrics-changed", listener)
      }
    },
    registerEmergencyShortcut(listener) {
      try {
        const registered = globalShortcut.register(emergencyAccelerator, listener)
        if (!registered) {
          console.error(`Could not register privacy screen emergency shortcut ${emergencyAccelerator}`)
          return () => {}
        }
      } catch (error) {
        console.error("Could not register privacy screen emergency shortcut", error)
        return () => {}
      }
      return () => {
        try { globalShortcut.unregister(emergencyAccelerator) }
        catch (error) { console.error("Could not unregister privacy screen emergency shortcut", error) }
      }
    },
    lockScreen: lockNativeScreen,
    onScreenLockChanged(listener) {
      const locked = () => listener(true)
      const unlocked = () => listener(false)
      powerMonitor.on("lock-screen", locked)
      powerMonitor.on("unlock-screen", unlocked)
      return () => {
        powerMonitor.removeListener("lock-screen", locked)
        powerMonitor.removeListener("unlock-screen", unlocked)
      }
    },
  }
}

/**
 * Persists the host preference and covers local displays while a non-preview
 * remote desktop viewer is connected. Closing releases overlays without
 * changing the saved preference.
 */
export class PrivacyScreenController {
  readonly #path: string
  readonly #host: PrivacyScreenHost
  readonly #supported: boolean
  readonly #windows = new Map<number, PrivacyScreenWindow>()
  #unsubscribeDisplays: (() => void) | undefined
  #unregisterShortcut: (() => void) | undefined
  #unsubscribeLock: () => void
  #stopRemoteControl: (() => Promise<unknown> | unknown) | undefined
  #enabled = false
  #loaded = false
  #remoteDesktopActive = false
  #screenLocked = false
  #emergencyRunning = false
  #emergencyHold = false
  #closed = false

  constructor(
    path: string,
    host: PrivacyScreenHost = createElectronPrivacyScreenHost(),
    platform: NodeJS.Platform = process.platform,
  ) {
    this.#path = path
    this.#host = host
    this.#supported = privacyScreenSupported(platform)
    this.#unsubscribeLock = host.onScreenLockChanged(locked => { this.#handleScreenLockChanged(locked) })
  }

  /** Wired by the desktop host to stop remote desktop peers before locking the screen. */
  setRemoteDesktopStopper(stopper: () => Promise<unknown> | unknown): void {
    this.#stopRemoteControl = stopper
  }

  get(): PrivacyScreenState {
    if (!this.#loaded) {
      let enabled = false
      try {
        const stored: unknown = JSON.parse(readFileSync(this.#path, "utf8"))
        if (!stored || typeof stored !== "object" || !("enabled" in stored)
          || typeof stored.enabled !== "boolean") throw new Error("Invalid privacy screen settings")
        enabled = stored.enabled
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
      }
      this.#enabled = enabled
      this.#loaded = true
      try { this.#sync() }
      catch (error) {
        this.#enabled = false
        this.#syncQuietly()
        throw error
      }
    }
    return { enabled: this.#enabled }
  }

  setEnabled(enabled: boolean): PrivacyScreenState {
    const previous = this.#enabled
    this.#enabled = enabled
    try { this.#sync() }
    catch (error) {
      this.#enabled = previous
      this.#syncQuietly()
      throw error
    }
    try {
      mkdirSync(dirname(this.#path), { recursive: true })
      const temporary = `${this.#path}.tmp`
      writeFileSync(temporary, JSON.stringify({ enabled }, null, 2) + "\n", { mode: 0o600 })
      renameSync(temporary, this.#path)
    } catch (error) {
      this.#enabled = previous
      this.#syncQuietly()
      throw error
    }
    this.#loaded = true
    return { enabled: this.#enabled }
  }

  /** Called from the local daemon connection with its aggregate non-preview viewer count. */
  setRemoteDesktopActive(active: boolean): void {
    if (this.#closed || this.#remoteDesktopActive === active) return
    this.#remoteDesktopActive = active
    try { this.#sync() }
    catch (error) { console.error("Could not update privacy screen", error) }
  }

  /** Releases overlays on app shutdown without changing the saved preference. */
  close(): void {
    this.#closed = true
    this.#remoteDesktopActive = false
    this.#emergencyHold = false
    this.#unsubscribeLock()
    this.#hide()
  }

  #shouldCover(): boolean {
    if (!this.#supported || this.#closed || this.#screenLocked || !this.#enabled) return false
    return this.#remoteDesktopActive || this.#emergencyHold
  }

  #handleScreenLockChanged(locked: boolean): void {
    if (this.#closed || this.#screenLocked === locked) return
    this.#screenLocked = locked
    try { this.#sync() }
    catch (error) { console.error("Could not update privacy screen lock state", error) }
  }

  async #emergencyStop(): Promise<void> {
    if (this.#closed || this.#emergencyRunning || !this.#shouldCover()) return
    this.#emergencyRunning = true
    this.#emergencyHold = true
    this.#syncQuietly()
    let stop: Promise<unknown> = Promise.resolve()
    try { stop = Promise.resolve(this.#stopRemoteControl?.()) }
    catch (error) { stop = Promise.reject(error) }
    let lock: Promise<unknown> = Promise.resolve()
    try { lock = Promise.resolve(this.#host.lockScreen()) }
    catch (error) { lock = Promise.reject(error) }
    const [stopResult, lockResult] = await Promise.allSettled([stop, lock])
    if (stopResult.status === "rejected") {
      console.error("Could not disconnect remote desktop during privacy screen emergency stop", stopResult.reason)
    }
    if (lockResult.status === "rejected") {
      console.error("Could not lock the computer during privacy screen emergency stop", lockResult.reason)
    }
    this.#emergencyRunning = false
    this.#emergencyHold = false
    this.#remoteDesktopActive = false
    this.#syncQuietly()
  }

  #sync(): void {
    if (!this.#shouldCover()) {
      this.#hide()
      return
    }
    if (!this.#unsubscribeDisplays) {
      this.#unsubscribeDisplays = this.#host.onDisplaysChanged(() => {
        try { this.#sync() }
        catch (error) { console.error("Could not update privacy screen displays", error) }
      })
    }
    if (!this.#unregisterShortcut) {
      this.#unregisterShortcut = this.#host.registerEmergencyShortcut(() => { void this.#emergencyStop() })
    }
    const page = privacyScreenDocument(this.#host.emergencyShortcutLabel)
    const displays = this.#host.displays()
    const current = new Set<number>()
    for (const display of displays) {
      current.add(display.id)
      const bounds = displayBounds(display)
      const existing = this.#windows.get(display.id)
      if (existing) {
        if (existing.isDestroyed()) {
          this.#windows.delete(display.id)
        } else {
          existing.setBounds(bounds)
          continue
        }
      }
      const window = this.#host.createWindow(display, page)
      this.#windows.set(display.id, window)
      window.onClosed(() => {
        if (this.#windows.get(display.id) !== window) return
        this.#windows.delete(display.id)
        if (!this.#shouldCover()) return
        queueMicrotask(() => {
          if (!this.#shouldCover()) return
          try { this.#sync() }
          catch (error) { console.error("Could not restore privacy screen", error) }
        })
      })
      window.showInactive()
    }
    for (const [id, window] of [...this.#windows]) {
      if (current.has(id)) continue
      this.#windows.delete(id)
      if (!window.isDestroyed()) window.destroy()
    }
  }

  #syncQuietly(): void {
    try { this.#sync() }
    catch (error) { console.error("Could not update privacy screen", error) }
  }

  #hide(): void {
    this.#unregisterShortcut?.()
    this.#unregisterShortcut = undefined
    this.#unsubscribeDisplays?.()
    this.#unsubscribeDisplays = undefined
    for (const window of this.#windows.values()) {
      if (!window.isDestroyed()) window.destroy()
    }
    this.#windows.clear()
  }
}
