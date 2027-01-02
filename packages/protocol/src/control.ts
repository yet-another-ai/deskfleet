import type { TerminalDial, TerminalSummary } from "./terminal.ts"
import type { CatalogMethods } from "./catalog.ts"
import type { FilesystemMethods } from "./filesystem.ts"
import type { ProviderMethods } from "./provider.ts"
import type { CentralStatus, EnrollmentTarget, HostCentralStatus, MachineEnrollment, PreparedEnrollment } from "./central.ts"
import type { SystemMethods } from "./system.ts"

/** Desktop signaling payloads. Media remains on WebRTC. */
export type VideoCodec = "h264" | "h265" | "av1" | "pyrowave"

export interface IceCandidate {
  candidate: string
  sdpMid?: string
  sdpMlineIndex?: number
  usernameFragment?: string
}

export interface DesktopDisplay {
  /** Opaque capture/input identifier; never a user-facing monitor number. */
  id: number
  name?: string
  displayNumber?: number
  width: number
  height: number
  refreshRateHz: number
  codecs: VideoCodec[]
}

export interface DesktopCapabilities {
  displays: DesktopDisplay[]
  audio: boolean
  /** The installed Windows service and current policy permit Ctrl+Alt+Del. */
  secureAttention?: boolean
}

export interface DesktopOffer {
  /** Chosen by the client before subscribing to trickle ICE events. */
  sessionId: string
  sdp: string
  codec: VideoCodec
  audio: boolean
}

export interface TerminalOffer {
  sessionId: string
  sdp: string
}

export type AndroidEmulatorAction = "back" | "home" | "recents" | "power" | "rotate"

export interface AndroidEmulatorSummary {
  id: string
  name: string
  running: boolean
  pid?: number
  serial?: string
  grpcPort?: number
  width?: number
  height?: number
  codecs: VideoCodec[]
}

export interface DesktopStart {
  sessionId: string
  displayId: number
  /** Optional running Android Emulator ID; streams the emulator via gRPC instead of a host display. */
  emulatorId?: string
  control?: boolean
  /** Pin the selected codec for this peer (used by manual codec preferences). */
  forceCodec?: boolean
  /** Initial delivery on the negotiated audio track, applied before capture starts. */
  audio?: boolean
  fps?: number
  /** Adaptive bitrate ceiling in bits/sec (default 8_000_000). */
  bitrateBps?: number
  /** Bound encoded video dimensions while preserving the display aspect ratio. */
  maxWidth?: number
  maxHeight?: number
  /** Low-resolution background thumbnail. Previews do not trigger host privacy screens. */
  preview?: boolean
}

/** Classified desktop peer failures that callers may surface or handle. */
export type DesktopErrorReason = "encoder" | "lowBandwidth" | "accessibility"

const ACCESSIBILITY_PERMISSION_FAILURE = "desktop control needs Accessibility permission on the remote Mac"

export function isDesktopErrorReason(reason: unknown): reason is DesktopErrorReason {
  return reason === "encoder" || reason === "lowBandwidth" || reason === "accessibility"
}

/** Classify desktop failures at the native boundary and preserve a reason already carried by transport errors. */
export function desktopErrorReason(error: unknown): DesktopErrorReason | undefined {
  if (typeof error === "object" && error !== null) {
    const reason = (error as { reason?: unknown }).reason
    if (isDesktopErrorReason(reason)) return reason
    if (error instanceof AggregateError && error.cause !== undefined) return desktopErrorReason(error.cause)
  }
  const message = error instanceof Error ? error.message : String(error)
  return message === ACCESSIBILITY_PERMISSION_FAILURE ? "accessibility" : undefined
}

export type DesktopEvent =
  | { sessionId: string; kind: "iceCandidate"; candidate: IceCandidate }
  | { sessionId: string; kind: "stateChanged"; state: string }
  | { sessionId: string; kind: "error"; error: string; reason?: DesktopErrorReason }

export function desktopErrorEvent(sessionId: string, error: string, reason?: string | null): Extract<DesktopEvent, { kind: "error" }> {
  return { sessionId, kind: "error", error, ...(isDesktopErrorReason(reason) ? { reason } : {}) }
}

/** Native startup can fail before the daemon forwards the matching peer event. */
export function desktopStartupFailure(error: unknown, failure?: { message: string; reason?: string | null } | null): unknown {
  return failure && isDesktopErrorReason(failure.reason)
    ? Object.assign(new Error(failure.message), { reason: failure.reason })
    : error
}

export function encoderFailure(message: string): Error & { reason: DesktopErrorReason } {
  return Object.assign(new Error(message), { reason: "encoder" as const })
}

function failureMessage(error: unknown): string {
  if (error instanceof AggregateError) return `${error.message}: ${error.errors.map(failureMessage).join("; ")}`
  return error instanceof Error ? error.message : String(error)
}

export function desktopStartupCleanupFailure(startupError: unknown, cleanup: unknown): AggregateError {
  const failure = new AggregateError([startupError, cleanup], `Desktop startup failed: ${failureMessage(startupError)}; peer cleanup failed: ${failureMessage(cleanup)}`, { cause: startupError })
  // Cleanup can report a terminated encoder after joining it. Retry policy still
  // belongs to the startup failure, never to a secondary cleanup diagnostic.
  const reason = desktopErrorReason(startupError)
  return Object.assign(failure, reason ? { reason } : {})
}

export interface DesktopPermission {
  status: "checking" | "requesting" | "granted" | "denied" | "not-required" | "error"
  error?: string
}

export type LinuxDesktopBackend = "wayland" | "x11" | null

export interface DesktopPermissionsState {
  /** Selected by the daemon; undefined on other operating systems. */
  linuxDesktopBackend?: LinuxDesktopBackend
  screenCapturePermission: DesktopPermission
  accessibilityPermission: DesktopPermission
  fullDiskAccessPermission: DesktopPermission
}

export const DESKTOP_PERMISSION_KINDS = ["fullDiskAccess", "screenCapture", "accessibility"] as const
export type DesktopPermissionKind = typeof DESKTOP_PERMISSION_KINDS[number]

/** One incoming remote-control session currently driving this machine. */
export interface ActiveDesktopController {
  peerId: string
  teamId: string
  userId: string
  deviceId: string
  expiresAt: string
}

export interface LocalDaemonInfo extends DesktopPermissionsState {
  name: string
  desktop: boolean
  /** Non-preview remote desktop viewers currently streaming from this host. */
  activeDesktopViewers: number
  /** Controllers already active when the control connection authenticated. */
  desktopControllers?: ActiveDesktopController[]
}

export type DaemonEvent =
  | { kind: "desktopPermissionsChanged"; permissions: DesktopPermissionsState }
  | { kind: "desktopViewersChanged"; active: number }
  | { kind: "desktopControllersChanged"; controllers: ActiveDesktopController[] }
  | { kind: "localChannelMessage"; peerId: string; sequence: number; data: string; isString: boolean }
  | { kind: "localChannelClosed"; peerId: string; error?: string }

export const DEFAULT_SHUTDOWN_CONTINUE_PROMPT = "The previous turn was interrupted because DeskFleet exited. Please continue."

export interface ShutdownParams {
  /** Interrupt running agent sessions and queue a system backlog input so they resume on next start. */
  autoContinue?: boolean
  /** Custom continuation prompt written to the system backlog when `autoContinue` is true. */
  continuePrompt?: string
}

/** Host setup and authenticated local channel claims. Team resources require a registration. */
export interface ControlMethods {
  permissionsRefresh: { params: Record<string, never>; result: DesktopPermissionsState }
  permissionRequest: { params: { permission: DesktopPermissionKind }; result: DesktopPermissionsState }
  centralStatus: { params: Record<string, never>; result: HostCentralStatus }
  centralPrepareEnrollment: { params: EnrollmentTarget; result: PreparedEnrollment }
  centralEnroll: { params: MachineEnrollment; result: CentralStatus }
  /**
   * Live local catalog for the desktop host (accountless Open With).
   * Authenticated control clients only; not a substitute for Team-scoped machine RPC.
   */
  catalogList: CatalogMethods["catalogList"]
  localOpen: { params: { peerId: string; token: string; teamId: string; machineId: string }; result: null }
  localSend: { params: { peerId: string; data: string; isString: boolean }; result: null }
  /** One-way credit release on the claiming control socket. */
  localAck: { params: { peerId: string; sequence: number }; result: null }
  localClose: { params: { peerId: string }; result: null }
  hello: { params: { token: string }; result: LocalDaemonInfo }
  shutdown: { params: ShutdownParams; result: null }
  /** Emergency stop: close every active remote desktop peer and return the stopped count. */
  desktopDisconnect: { params: Record<string, never>; result: number }
  capabilities: { params: { preview?: boolean }; result: DesktopCapabilities }
}

/** Validated by the machine selected by the backend, independent of discovery framing. */
export interface MachineMethods extends Pick<CatalogMethods, "catalogList" | "workspaceCreate" | "workspaceUpdate" | "workspaceDelete">,
  FilesystemMethods, ProviderMethods, SystemMethods {
  capabilities: ControlMethods["capabilities"]
  androidEmulatorList: { params: Record<string, never>; result: AndroidEmulatorSummary[] }
  androidEmulatorStart: { params: { id: string }; result: AndroidEmulatorSummary }
  androidEmulatorStop: { params: { id: string }; result: null }
  androidEmulatorAction: { params: { id: string; action: AndroidEmulatorAction }; result: null }
  terminalList: { params: Record<string, never>; result: TerminalSummary[] }
  terminalDial: { params: TerminalDial; result: TerminalSummary }
  terminalHangup: { params: { terminalId: string }; result: null }
}

export type ControlMethod = keyof ControlMethods
export type ControlRequest = {
  [M in ControlMethod]: { id: number; method: M; params: ControlMethods[M]["params"] }
}[ControlMethod]
export type ControlMessage =
  | { id: number; result: unknown; error?: never }
  | { id: number; error: string; reason?: DesktopErrorReason; result?: never }
  | { event: DaemonEvent }

export interface DaemonDiscovery {
  endpoint: string
  token: string
  /** Process ID of the daemon host (standalone daemon or embedding desktop process). */
  pid?: number
}

/** Maximum serialized discovery request size, including framing. */
export const MAX_CONTROL_MESSAGE_BYTES = 256 * 1024
/** DataChannel messages are chunked before crossing the discovery IPC socket. */
export const MAX_LOCAL_MESSAGE_BYTES = 64 * 1024
export const LOCAL_CHANNEL_BUFFER_BYTES = 1024 * 1024
export const LOCAL_CHANNEL_BUFFER_MESSAGES = 1024
