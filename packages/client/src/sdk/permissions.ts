import { defineKey } from "injeca"
import type { DevicePermissionsApi } from "../permissions.ts"

/**
 * Exclusive client SDK capability for device/app OS permissions
 * (notifications, microphone, speech recognition, local network, screen capture).
 */
export const devicePermissionsApiKey = defineKey<DevicePermissionsApi>("deskfleet:sdk:device-permissions", {
  exclusive: true,
})
