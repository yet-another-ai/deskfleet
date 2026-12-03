export const APPLICATION_RESTART_CHANNEL = "deskfleet:application-restart"
export const APPLICATION_DEVTOOLS_CHANNEL = "deskfleet:application-devtools"
export const APPLICATION_DEVTOOLS_CHANGED_EVENT = "deskfleet:application-devtools-changed"

export interface ApplicationDevToolsApi {
  isOpen(): Promise<boolean>
  toggle(point?: { x: number; y: number }): Promise<boolean>
  onChanged(listener: (open: boolean) => void): () => void
}

export interface ApplicationApi {
  restart(): Promise<void>
  devtools?: ApplicationDevToolsApi
}
