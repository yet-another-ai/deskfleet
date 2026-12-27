import type { TerminalDial, TerminalSessionEvent, TerminalSummary } from "@deskfleet/protocol/terminal"
import type { ChannelSignaling } from "./message-channel-connection.ts"

export type { TerminalDial, TerminalSessionEvent, TerminalSummary } from "@deskfleet/protocol/terminal"

export const TERMINAL_SESSION_EVENT = "deskfleet:terminal-session"

/** Shell lifecycle is separate from the local or remote channel carrying terminal I/O. */
export interface TerminalSignalingApi extends ChannelSignaling {
  /** Each terminal can own an independent logical stream on a shared physical peer. */
  multiplexed?: boolean
  list(): Promise<TerminalSummary[]>
  dial(options: TerminalDial): Promise<TerminalSummary>
  hangup(terminalId: string): Promise<void>
  /** Registration-scoped invalidation when the host only signals a list change. */
  onListChanged?(listener: () => void): () => void
  onSessionEvent(listener: (event: TerminalSessionEvent) => void): () => void
}
