import {
  DEVICE_PERMISSION_KINDS,
  desktopDevicePermissionKinds,
  type DevicePermissionKind,
  type DevicePermissionState,
} from "@deskfleet/client/permissions"
import type { DevicePermissionsRpc } from "@deskfleet/client/plugins/index"
import {
  checkMicrophoneAccess,
  checkScreenCaptureAccess,
  checkSpeechRecognitionAccess,
  openMicrophoneSettings,
  openScreenCaptureSettings,
  openSpeechRecognitionSettings,
  requestMicrophoneAccess,
  requestScreenCaptureAccess,
  requestSpeechRecognitionAccess,
  type DevicePermissionStatus as NativeDevicePermissionStatus,
} from "@deskfleet/native"
import { invoke } from "injeca"
import {
  defineDesktopMainPlugin,
  pluginMainEventaKey,
  type PluginDefinition,
} from "../../sdk/index.ts"

export interface DesktopDevicePermissionsNative {
  checkMicrophoneAccess(): Promise<NativeDevicePermissionStatus | null>
  requestMicrophoneAccess(): Promise<NativeDevicePermissionStatus | null>
  openMicrophoneSettings(): Promise<void>
  checkSpeechRecognitionAccess(): Promise<NativeDevicePermissionStatus | null>
  requestSpeechRecognitionAccess(): Promise<NativeDevicePermissionStatus | null>
  openSpeechRecognitionSettings(): Promise<void>
  checkScreenCaptureAccess(): Promise<boolean | null>
  requestScreenCaptureAccess(): Promise<boolean | null>
  openScreenCaptureSettings(): Promise<void>
}

const defaultDesktopDevicePermissionsNative: DesktopDevicePermissionsNative = {
  checkMicrophoneAccess,
  requestMicrophoneAccess,
  openMicrophoneSettings,
  checkSpeechRecognitionAccess,
  requestSpeechRecognitionAccess,
  openSpeechRecognitionSettings,
  checkScreenCaptureAccess,
  requestScreenCaptureAccess,
  openScreenCaptureSettings,
}

export function validateDevicePermissionKind(value: unknown): DevicePermissionKind {
  if (typeof value !== "string" || !DEVICE_PERMISSION_KINDS.includes(value as DevicePermissionKind)) {
    throw new Error("Invalid device permission kind")
  }
  return value as DevicePermissionKind
}

function mapNativeStatus(status: NativeDevicePermissionStatus | null): DevicePermissionState {
  if (status === null) return { status: "not-required" }
  if (status === "unsupported") return { status: "unsupported" }
  return { status, canOpenSettings: true }
}

function mapScreenCaptureCheck(granted: boolean | null): DevicePermissionState {
  if (granted === null) return { status: "not-required" }
  return granted ? { status: "granted" } : { status: "default", canOpenSettings: true }
}

function mapScreenCaptureRequest(granted: boolean | null): DevicePermissionState {
  if (granted === null) return { status: "not-required" }
  return granted ? { status: "granted" } : { status: "denied", canOpenSettings: true }
}

export function createDevicePermissionsDesktopMainPlugin(options: {
  platform?: NodeJS.Platform
  native?: DesktopDevicePermissionsNative
} = {}): PluginDefinition {
  const platform = options.platform ?? process.platform
  const supported = new Set<DevicePermissionKind>(
    desktopDevicePermissionKinds(
      platform === "darwin" || platform === "win32" || platform === "linux" ? platform : "web",
    ),
  )
  const native = options.native ?? defaultDesktopDevicePermissionsNative

  return defineDesktopMainPlugin("device-permissions", container => {
    invoke(container, {
      dependsOn: { eventa: pluginMainEventaKey },
      callback({ eventa }) {
        eventa.handleApi<DevicePermissionsRpc>({
          async check(rawKind) {
            const kind = validateDevicePermissionKind(rawKind)
            if (!supported.has(kind)) return { status: "unsupported" }
            if (kind === "microphone") return mapNativeStatus(await native.checkMicrophoneAccess())
            if (kind === "speechRecognition") return mapNativeStatus(await native.checkSpeechRecognitionAccess())
            if (kind === "screenCapture") return mapScreenCaptureCheck(await native.checkScreenCaptureAccess())
            return { status: "unsupported" }
          },
          async request(rawKind) {
            const kind = validateDevicePermissionKind(rawKind)
            if (!supported.has(kind)) return { status: "unsupported" }
            if (kind === "microphone") return mapNativeStatus(await native.requestMicrophoneAccess())
            if (kind === "speechRecognition") return mapNativeStatus(await native.requestSpeechRecognitionAccess())
            if (kind === "screenCapture") return mapScreenCaptureRequest(await native.requestScreenCaptureAccess())
            return { status: "unsupported" }
          },
          async openSettings(rawKind) {
            const kind = validateDevicePermissionKind(rawKind)
            if (!supported.has(kind)) return
            if (kind === "microphone") await native.openMicrophoneSettings()
            else if (kind === "speechRecognition") await native.openSpeechRecognitionSettings()
            else if (kind === "screenCapture") await native.openScreenCaptureSettings()
          },
        })
      },
    })
  })
}

export const devicePermissionsDesktopMainPlugin: PluginDefinition =
  createDevicePermissionsDesktopMainPlugin()
