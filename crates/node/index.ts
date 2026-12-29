import { join } from "node:path"
import type { AndroidEmulatorInfo, DesktopPreview, DesktopStreamPool, DisplayInfo, LocalApplication, LocalNetworkAccessRequest, NativeCatalog, NativeInfo, NativePeer, NativeTerminal, NotificationPermission, PeerConfig, SystemStatus, TerminalConfig, LinuxDesktopAccess } from "./bindings.d.ts"
import type { NatTestResult } from "./bindings.d.ts"
import type { NativeSpeech, NativeSpeechStatus } from "./bindings.d.ts"
import type { NativeKeepAwakeOutcome, NativeKeepAwakeRequest } from "./bindings.d.ts"

export type { AndroidEmulatorInfo, DesktopConfig, DesktopPreview, DesktopStreamPool, DisplayInfo, IceCandidate, IceServer, MediaFailure, NativeInfo, NativePeer, NativeTerminal, NotificationPermission, PeerConfig, PeerEvent, TerminalConfig, TerminalEvent, VideoCodec, LinuxDesktopAccess } from "./bindings.d.ts"
export type { CatalogDirectory, CatalogSnapshot, CatalogWorkspace, CatalogWorkspaceSession, CatalogWorktree, NativeCatalog } from "./bindings.d.ts"
export type { SystemStatus } from "./bindings.d.ts"
export type { LocalApplication, LocalApplicationKind } from "./bindings.d.ts"
export type { LocalNetworkAccessRequest } from "./bindings.d.ts"
export type { NatMapping, NatFiltering, NatTestStatus, NatTestResult } from "./bindings.d.ts"
export type { NativeSpeech, NativeSpeechEvent, NativeSpeechStatus } from "./bindings.d.ts"
export type { GitBranchConfig, GitPolicyPreflight, GitRemote, GitWatchState } from "./bindings.d.ts"
export type { NativeKeepAwakeOutcome, NativeKeepAwakeRequest } from "./bindings.d.ts"

type Bindings = typeof import("./bindings.d.ts")
let bindings: Bindings | undefined

let loadBindings = (): Bindings => {
  const addon = { exports: {} as Bindings }
  process.dlopen(addon, join(import.meta.dirname, "deskfleet.node"))
  return addon.exports
}

/** The standalone entry supplies its embedded addon before daemon startup. */
export function configureNativeBindings(loader: () => Bindings): void {
  loadBindings = loader
}

export function nativeInfo(): NativeInfo {
  return (bindings ??= loadBindings()).nativeInfo()
}

/** Lock the current interactive OS session for the privacy screen emergency action. */
export function lockScreen(): Promise<void> {
  return (bindings ??= loadBindings()).lockScreen()
}

/** Apply native OS keep-awake assertions for this process. */
export function setKeepAwake(request: NativeKeepAwakeRequest): Promise<NativeKeepAwakeOutcome> {
  return (bindings ??= loadBindings()).setKeepAwake(request)
}

export function gitInspectPolicy(path: string, gitDirOnly = false) {
  return (bindings ??= loadBindings()).gitInspectPolicy(path, gitDirOnly)
}

export function gitWatchState(root: string) {
  return (bindings ??= loadBindings()).gitWatchState(root)
}

export function gitIgnoredPaths(root: string, paths: string[]) {
  return (bindings ??= loadBindings()).gitIgnoredPaths(root, paths)
}

export function gitExpandUserPath(raw: string) {
  return (bindings ??= loadBindings()).gitExpandUserPath(raw)
}

/** Read machine CPU and memory usage on a native worker. */
export function systemStatus(): Promise<SystemStatus> {
  return (bindings ??= loadBindings()).systemStatus()
}

/** Read the current connection's OS metered/low-data hint; false if unknown. */
export function isNetworkMetered(): Promise<boolean> {
  return (bindings ??= loadBindings()).isNetworkMetered()
}

/** Test the desktop client's current IPv4 NAT behavior against an RFC 5780 server. */
export function testNat(server: string): Promise<NatTestResult> {
  return (bindings ??= loadBindings()).testNat(server)
}

/** Discover supported applications installed on this desktop client. */
export function scanLocalApplications(): Promise<LocalApplication[]> {
  return (bindings ??= loadBindings()).scanLocalApplications()
}

/** Open one local directory using a supported, installed application. */
export function openLocalApplication(applicationId: string, directory: string): Promise<void> {
  return (bindings ??= loadBindings()).openLocalApplication(applicationId, directory)
}

export function createPeer(config: PeerConfig = {}): Promise<NativePeer> {
  return (bindings ??= loadBindings()).createPeer(config)
}

/** Allocate a registration's sharing pool without starting capture. */
export function createDesktopStreamPool(): DesktopStreamPool {
  return new (bindings ??= loadBindings()).DesktopStreamPool()
}

export function createDesktopPreview(displayId: number): DesktopPreview {
  return new (bindings ??= loadBindings()).DesktopPreview(displayId)
}

export function createTerminal(config: TerminalConfig): Promise<NativeTerminal> {
  return (bindings ??= loadBindings()).createTerminal(config)
}

/** Probe native dictation without requesting microphone or speech permission. */
export function speechStatus(locale: string): Promise<NativeSpeechStatus> {
  return (bindings ??= loadBindings()).speechStatus(locale)
}

/** Start one local microphone dictation and consume its event stream. */
export function createSpeech(sessionId: string, locale: string): Promise<NativeSpeech> {
  return (bindings ??= loadBindings()).createSpeech(sessionId, locale)
}

export function openCatalog(databasePath: string, machineName: string): Promise<NativeCatalog> {
  return (bindings ??= loadBindings()).openCatalog(databasePath, machineName)
}

export function openInMemoryCatalog(machineName: string): Promise<NativeCatalog> {
  return (bindings ??= loadBindings()).openInMemoryCatalog(machineName)
}

export function supportedVideoCodecs(displayId: number): Promise<string[]> {
  return (bindings ??= loadBindings()).supportedVideoCodecs(displayId)
}

export function captureDisplays(): Promise<DisplayInfo[]> {
  return (bindings ??= loadBindings()).captureDisplays()
}

export function listAndroidEmulators(): Promise<AndroidEmulatorInfo[]> {
  return (bindings ??= loadBindings()).listAndroidEmulators()
}

export function startAndroidEmulator(avdId: string): Promise<AndroidEmulatorInfo> {
  return (bindings ??= loadBindings()).startAndroidEmulator(avdId)
}

export function stopAndroidEmulator(id: string): Promise<void> {
  return (bindings ??= loadBindings()).stopAndroidEmulator(id)
}

/** Stop every DeskFleet-spawned Android Emulator cleanly on daemon shutdown. */
export function stopAllAndroidEmulators(): Promise<number> {
  return (bindings ??= loadBindings()).stopAllAndroidEmulators()
}

export function sendAndroidEmulatorAction(id: string, action: string): Promise<void> {
  return (bindings ??= loadBindings()).sendAndroidEmulatorAction(id, action)
}

/** Report whether the active `self` desktop backend carries system audio. */
export function desktopAudioSupported(): Promise<boolean> {
  return (bindings ??= loadBindings()).desktopAudioSupported()
}

/** Check the daemon's Full Disk Access without opening macOS settings; null elsewhere. */
export function checkFullDiskAccess(): Promise<boolean | null> {
  return (bindings ??= loadBindings()).checkFullDiskAccess()
}

/** Check screen recording access without prompting or starting capture; null elsewhere. */
export function checkScreenCaptureAccess(): Promise<boolean | null> {
  return (bindings ??= loadBindings()).checkScreenCaptureAccess()
}

/** Check Accessibility without prompting or opening an input controller; null elsewhere. */
export function checkAccessibilityAccess(): Promise<boolean | null> {
  return (bindings ??= loadBindings()).checkAccessibilityAccess()
}

/** Check the daemon's Full Disk Access and open macOS settings if needed; null elsewhere. */
export function requestFullDiskAccess(): Promise<boolean | null> {
  return (bindings ??= loadBindings()).requestFullDiskAccess()
}

/** Request permission in the calling process; null means no upfront request on this platform. */
export function requestScreenCaptureAccess(): Promise<boolean | null> {
  return (bindings ??= loadBindings()).requestScreenCaptureAccess()
}

/** Request Accessibility in the daemon's process without opening an input controller. */
export function requestAccessibilityAccess(): Promise<boolean | null> {
  return (bindings ??= loadBindings()).requestAccessibilityAccess()
}

/** Try to trigger macOS local-network consent; the outcome never confirms a grant. */
export function requestLocalNetworkAccess(): Promise<LocalNetworkAccessRequest> {
  return (bindings ??= loadBindings()).requestLocalNetworkAccess()
}

/** Open macOS Local Network settings for this desktop app; a no-op elsewhere. */
export function openLocalNetworkSettings(): Promise<void> {
  return (bindings ??= loadBindings()).openLocalNetworkSettings()
}

/** Check system notification authorization without prompting; null elsewhere. */
export function checkNotificationAccess(): Promise<NotificationPermission | null> {
  return (bindings ??= loadBindings()).checkNotificationAccess()
}

/** Request system notification authorization in the calling process; null elsewhere. */
export function requestNotificationAccess(): Promise<NotificationPermission | null> {
  return (bindings ??= loadBindings()).requestNotificationAccess()
}

/** The native-selected desktop backend; absent outside an interactive Linux session. */
export function linuxDesktopBackend(): "wayland" | "x11" | null {
  return (bindings ??= loadBindings()).linuxDesktopBackend()
}

/** Authorize Linux access; explicit Wayland reselection replaces the saved screen selection. */
export function requestLinuxDesktopAccess(directory: string, reselectSources = false): Promise<LinuxDesktopAccess> {
  return (bindings ??= loadBindings()).requestLinuxDesktopAccess(directory, reselectSources)
}

/** Check Linux desktop access without opening a consent dialog. */
export function checkLinuxDesktopAccess(): Promise<LinuxDesktopAccess> {
  return (bindings ??= loadBindings()).checkLinuxDesktopAccess()
}

/** Wait until Wayland access changes, or until desktop shutdown. */
export function waitLinuxDesktopAccessChange(seen: number): Promise<number | null> {
  return (bindings ??= loadBindings()).waitLinuxDesktopAccessChange(seen)
}

/** Close the daemon's Linux desktop access resources. */
export function closeLinuxDesktopAccess(): Promise<void> {
  return (bindings ??= loadBindings()).closeLinuxDesktopAccess()
}

/** Check whether the selected desktop can supply unencoded preview frames. */
export function desktopPreviewSupported(): Promise<boolean> {
  return (bindings ??= loadBindings()).desktopPreviewSupported()
}

/** Discover platform desktop support without opening a consent dialog. */
export function desktopSupported(): Promise<boolean> {
  return (bindings ??= loadBindings()).desktopSupported()
}

/** Read Windows service and policy support for Ctrl+Alt+Del; false elsewhere. */
export function secureAttentionSupported(): Promise<boolean> {
  return (bindings ??= loadBindings()).secureAttentionSupported()
}

export function createCredentialPipe(name: string, first: boolean) {
  return (bindings ??= loadBindings()).createCredentialPipe(name, first)
}

export function windowsAskpassLauncher(): Buffer {
  return (bindings ??= loadBindings()).windowsAskpassLauncher()
}
