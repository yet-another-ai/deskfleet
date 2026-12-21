import { defineKey } from "injeca"
import type { AppIconApi } from "../app-icon.ts"

/**
 * Exclusive client SDK capability for switching the native home-screen app icon
 * (iOS alternate app icons and Android launcher activity-aliases).
 */
export const appIconApiKey = defineKey<AppIconApi>("deskfleet:sdk:app-icon", {
  exclusive: true,
})
