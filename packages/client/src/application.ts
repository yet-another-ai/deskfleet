export const APPLICATION_RESTART_CHANNEL = "deskfleet:application-restart"
export const APPLICATION_DEVTOOLS_CHANNEL = "deskfleet:application-devtools"
export const APPLICATION_DEVTOOLS_CHANGED_EVENT = "deskfleet:application-devtools-changed"
export const APPLICATION_EDIT_CHANNEL = "deskfleet:application-edit"

export type ApplicationEditAction = "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll"
export type ApplicationExitIntent = "quit" | "quitAndUpdate" | "restart"

export interface ExitRunningSession {
  teamId: string
  teamName?: string
  machineId: string
  sessionId: string
  workspaceName?: string
  title: string
  activity: "working" | "permission" | "question"
  resumable: boolean
}

export interface ApplicationExitPrompt {
  intent: ApplicationExitIntent
  sessions: ExitRunningSession[]
}

export interface ApplicationDevToolsApi {
  isOpen(): Promise<boolean>
  toggle(point?: { x: number; y: number }): Promise<boolean>
  inspect?: (point: { x: number; y: number }) => Promise<void>
  onChanged(listener: (open: boolean) => void): () => void
}

export interface ApplicationCaptureRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ApplicationShareFileRequest {
  name: string
  mimeType?: string
  data: Uint8Array
}

export interface ApplicationApi {
  restart(): Promise<void>
  edit?: (action: ApplicationEditAction) => Promise<void>
  capturePage?: (rect?: ApplicationCaptureRect) => Promise<Uint8Array | null>
  /** Native browser/OS eyedropper returning `#RRGGBB`, or `null` when dismissed. */
  pickScreenColor?: (signal?: AbortSignal) => Promise<string | null>
  /** Presents the host OS share/export sheet for an in-memory file (used on mobile WebViews where `<a download>` is inert). */
  shareFile?: (file: ApplicationShareFileRequest) => Promise<void>
  devtools?: ApplicationDevToolsApi
}
