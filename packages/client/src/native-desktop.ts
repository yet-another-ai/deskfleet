export interface NativeDesktopOptions {
  displayId: number
  control: boolean
  locale?: string
  theme?: "light" | "dark"
}

export interface NativeDesktopRequest extends NativeDesktopOptions {
  target: { teamId: string; machineId: string }
}

export type NativeDesktopPresentation = "fullscreen" | "drawer" | "hidden"

export interface ActiveNativeDesktop {
  sessionId: string
  target: { teamId: string; machineId: string }
  displayId: number
  title: string
  /** Set only on multi-display hosts: display name when reported, otherwise 1-based display number. */
  display?: string | number
  status: "connecting" | "starting" | "connected" | "disconnected" | "error"
  presentation: NativeDesktopPresentation
  error?: string
}

/** An independent viewer owned by the desktop application, not a renderer tab. */
export interface NativeDesktopApi {
  open(request: NativeDesktopRequest): Promise<void>
  getActive?(): ActiveNativeDesktop[]
  onActiveChanged?(listener: (sessions: ActiveNativeDesktop[]) => void): () => void
  present?(sessionId: string): Promise<void>
  disconnect?(sessionId: string): Promise<void>
}

export const NATIVE_DESKTOP_CHANNEL = "deskfleet:native-desktop"
