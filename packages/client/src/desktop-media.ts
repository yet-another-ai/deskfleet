import type {
  AndroidEmulatorAction,
  AndroidEmulatorSummary,
  DesktopCapabilities,
  DesktopEvent,
  DesktopOffer,
  DesktopStart,
  IceCandidate,
} from "@deskfleet/protocol/control"
export { desktopErrorReason, isDesktopErrorReason } from "@deskfleet/protocol/control"
import type { RelayDeniedReason } from "./relay.ts"
import type { NativeDesktopOptions } from "./native-desktop.ts"

export type {
  AndroidEmulatorAction,
  AndroidEmulatorSummary,
  DesktopCapabilities,
  DesktopDisplay,
  DesktopErrorReason,
  DesktopEvent,
  DesktopOffer,
  DesktopStart,
  IceCandidate,
  VideoCodec,
} from "@deskfleet/protocol/control"

/** Starts after SDP/ICE setup and covers the server RPC plus first-frame delivery. */
export const DESKTOP_START_TIMEOUT_MS = 120_000

/** A local connection target; this is not an enrolled machine identity. */
export interface LocalDesktopTarget {
  id: string
  name: string
  online: boolean
  desktop: boolean
  /** The target daemon's OS, independent of the viewer's host platform. */
  platform?: string
  error?: string
}

export interface DesktopMediaApi {
  /** Opens a separate native window for this authorized machine. */
  openNative?(options: NativeDesktopOptions): Promise<void>
  prepare?(sessionId: string): Promise<RTCIceServer[]>
  /** Additional context for a transport failure, without masking authorization errors. */
  connectionFailure?(sessionId: string): string | undefined
  /** The grant's structured reason, consulted only after a transport failure. */
  connectionFailureReason?(sessionId: string): RelayDeniedReason | null | undefined
  target(options?: { background?: boolean }): Promise<LocalDesktopTarget>
  capabilities(options?: { preview?: boolean }): Promise<DesktopCapabilities>
  /** Subscribe to one display on the shared machine transport. Returns the subscription cleanup. */
  preview?(displayId: number, onFrame: (jpeg: Uint8Array) => void, onError: (error: Error) => void): () => void
  androidEmulators?(): Promise<AndroidEmulatorSummary[]>
  startAndroidEmulator?(id: string): Promise<AndroidEmulatorSummary>
  stopAndroidEmulator?(id: string): Promise<void>
  androidEmulatorAction?(id: string, action: AndroidEmulatorAction): Promise<void>
  /** Used only when a desktop input answer does not declare a protocol. */
  daemonVersion(): Promise<string>
  offer(options: DesktopOffer): Promise<{ sdp: string }>
  candidate(sessionId: string, candidate: IceCandidate): Promise<void>
  start(options: DesktopStart): Promise<void>
  close(sessionId: string): Promise<void>
  onEvent(listener: (event: DesktopEvent) => void): () => void
}
