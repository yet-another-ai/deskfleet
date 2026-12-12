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
  provider: string
  providerName?: string
  providerIcon?: string
  activity: "working" | "permission" | "question"

  resumable: boolean
}

export interface ApplicationExitPrompt {
  intent: ApplicationExitIntent
  sessions: ExitRunningSession[]
}

export interface ApplicationExitDecision {
  confirmed: boolean
  autoContinue?: boolean
}

export interface ApplicationExitApi {
  getPrompt(): Promise<ApplicationExitPrompt | null>
  respond(decision: ApplicationExitDecision): Promise<void>
  onPromptChanged(listener: (prompt: ApplicationExitPrompt | null) => void): () => void
}

export interface ApplicationDevToolsApi {
  isOpen(): Promise<boolean>
  toggle(point?: { x: number; y: number }): Promise<boolean>
  inspect?: (point: { x: number; y: number }) => Promise<void>
  onChanged(listener: (open: boolean) => void): () => void
}

export interface ApplicationApi {
  restart(): Promise<void>
  edit?: (action: ApplicationEditAction) => Promise<void>
  devtools?: ApplicationDevToolsApi
  exit?: ApplicationExitApi
}

