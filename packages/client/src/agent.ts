import type { AgentEvent, AgentMethod, AgentMethods, AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { ChannelSignaling, ChannelState } from "./message-channel-connection.ts"

/** Agent operations share ACP framing across local and remote message channels. */
export interface AgentSignalingApi extends ChannelSignaling {
  /** Return undefined for calls the caller can send over its own Agent channel. */
  control?<M extends AgentMethod>(method: M, params: AgentMethods[M]["params"], channelState?: ChannelState): Promise<AgentMethods[M]["result"]> | undefined
  history?: {
    /** Race retained history against remote attachment; disabled for local channels. */
    parallel?(): boolean
    available(): boolean
    /** True when the machine is online and its authoritative roster has settled. */
    liveReady?(): boolean
    list(options?: { background?: boolean; sessionId?: string }): Promise<(AgentSessionRecord & { working?: boolean | "working" | "permission" | "question" })[]>
    snapshot(sessionId: string): Promise<AgentSnapshot>
    /** The contiguous event watermark can lag the Session sequence recorded in the snapshot. */
    snapshotWithProgress?(sessionId: string): Promise<{ snapshot: AgentSnapshot; lastEventSeq: string }>
    events(sessionId: string, after: string, limit: number, preview?: boolean, contentPage?: number, tail?: boolean): Promise<AgentEvent[]>
  }
}
