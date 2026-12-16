import type { DeskfleetDesktopApi, HostApi } from "@deskfleet/client/desktop-api"
import type { AppLocale } from "@deskfleet/client/i18n"

export const RENDERER_SCHEME = "deskfleet-app"
export const RENDERER_HOST = "bundle"
export const DEVELOPMENT_RENDERER_URL = "http://127.0.0.1:5173/"
export const BUNDLED_RENDERER_URL = `${RENDERER_SCHEME}://${RENDERER_HOST}/index.html`
export const DEVELOPMENT_TRANSFER_MINI_URL = "http://127.0.0.1:5173/transfer-mini.html"
export const BUNDLED_TRANSFER_MINI_URL = `${RENDERER_SCHEME}://${RENDERER_HOST}/transfer-mini.html`
export const DEVELOPMENT_REMOTE_CONTROL_MINI_URL = "http://127.0.0.1:5173/remote-control-mini.html"
export const BUNDLED_REMOTE_CONTROL_MINI_URL = `${RENDERER_SCHEME}://${RENDERER_HOST}/remote-control-mini.html`

export const MAIN_IPC_CHANNEL = "deskfleet:eventa:main"
export const MAIN_IPC_ERROR_CHANNEL = "deskfleet:eventa:main:error"
export const WINDOW_IPC_CHANNEL = "deskfleet:eventa:window"
export const WINDOW_IPC_ERROR_CHANNEL = "deskfleet:eventa:window:error"
export const TRANSFER_MINI_IPC_CHANNEL = "deskfleet:eventa:transfer-mini"
export const TRANSFER_MINI_IPC_ERROR_CHANNEL = "deskfleet:eventa:transfer-mini:error"
export const REMOTE_CONTROL_MINI_IPC_CHANNEL = "deskfleet:eventa:remote-control-mini"
export const REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL = "deskfleet:eventa:remote-control-mini:error"

/** The only surface exposed over Electron's contextBridge; Eventa runs in renderer and main. */
export interface DesktopIpcBridge {
  readonly platform: "darwin" | "linux" | "win32"
  readonly locale: AppLocale
  readonly includeCentral: boolean
  /** A local-only shell can supply its own registration without a Central account. */
  readonly localMachine?: Omit<DeskfleetDesktopApi, keyof HostApi>
  send(channel: string, payload: unknown): void
  on(channel: string, listener: (event: unknown, payload: unknown) => void): () => void
  pathForFile?(file: File): string
}

/** Narrow bridge for the separate transfer mini window; it exposes no filesystem or account authority. */
export interface TransferMiniIpcBridge {
  readonly platform: "darwin" | "linux" | "win32"
  readonly locale: AppLocale
  send(channel: string, payload: unknown): void
  on(channel: string, listener: (event: unknown, payload: unknown) => void): () => void
}

/** Narrow bridge for the remote-control indicator; it exposes no filesystem, account, or input authority. */
export interface RemoteControlMiniIpcBridge {
  readonly platform: "darwin" | "linux" | "win32"
  readonly locale: AppLocale
  send(channel: string, payload: unknown): void
  on(channel: string, listener: (event: unknown, payload: unknown) => void): () => void
}

export interface RendererEntrypoint {
  url: string
  mode: "bundle" | "development"
}

/**
 * Packaged builds always load the bundled renderer. Development builds accept
 * only the fixed loopback Vite server so an inherited environment variable
 * cannot point the privileged preload at another origin.
 */
export function resolveRendererEntrypoint(
  isPackaged: boolean,
  environmentUrl: string | undefined,
): RendererEntrypoint {
  if (isPackaged || environmentUrl === undefined) {
    return { url: BUNDLED_RENDERER_URL, mode: "bundle" }
  }
  if (environmentUrl !== DEVELOPMENT_RENDERER_URL) {
    throw new Error(
      `DESKFLEET_RENDERER_URL must be exactly ${DEVELOPMENT_RENDERER_URL} in development`,
    )
  }
  return { url: DEVELOPMENT_RENDERER_URL, mode: "development" }
}

function isRendererDocumentUrl(url: string, bundled: string, development: string): boolean {
  try {
    const candidate = new URL(url)
    if (candidate.search !== "" || candidate.username !== "" || candidate.password !== "") {
      return false
    }
    const identity = `${candidate.protocol}//${candidate.host}${candidate.pathname}`
    return identity === bundled || identity === development
  } catch {
    return false
  }
}

/** Whether a document URL is the main renderer, ignoring its router hash. */
export function isMainRendererUrl(url: string): boolean {
  return isRendererDocumentUrl(url, BUNDLED_RENDERER_URL, DEVELOPMENT_RENDERER_URL)
}

/** Whether a document URL is the dedicated transfer mini window renderer. */
export function isTransferMiniRendererUrl(url: string): boolean {
  return isRendererDocumentUrl(url, BUNDLED_TRANSFER_MINI_URL, DEVELOPMENT_TRANSFER_MINI_URL)
}

/** Resolves the transfer mini document from the same bundled or loopback renderer entrypoint. */
export function resolveTransferMiniUrl(entry: RendererEntrypoint): string {
  return new URL("transfer-mini.html", entry.url).toString()
}

/** Whether a document URL is the dedicated remote-control indicator renderer. */
export function isRemoteControlMiniRendererUrl(url: string): boolean {
  return isRendererDocumentUrl(url, BUNDLED_REMOTE_CONTROL_MINI_URL, DEVELOPMENT_REMOTE_CONTROL_MINI_URL)
}

/** Resolves the indicator document from the same bundled or loopback renderer entrypoint. */
export function resolveRemoteControlMiniUrl(entry: RendererEntrypoint): string {
  return new URL("remote-control-mini.html", entry.url).toString()
}
