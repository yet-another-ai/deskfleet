/** A person currently driving this computer in a remote-control session. */
export interface RemoteControlMiniController {
  peerId: string
  userId: string
  name?: string
  email?: string | null
}

export interface RemoteControlMiniState {
  controllers: RemoteControlMiniController[]
}

/** Narrow API for the always-on-top remote-control indicator window. */
export interface RemoteControlMiniApi {
  state(): Promise<RemoteControlMiniState>
  onChanged(listener: (state: RemoteControlMiniState) => void): () => void
}
