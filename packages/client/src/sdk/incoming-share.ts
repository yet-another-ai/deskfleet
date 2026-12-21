import { defineKey } from "injeca"
import type { IncomingShareApi } from "../incoming-share.ts"

/**
 * Exclusive client SDK capability for receiving files shared via the OS share menu.
 * Provided on Capacitor mobile (backed by `@capgo/capacitor-share-target` + native bridge)
 * and macOS Desktop; absent on pure Web browsers.
 */
export const incomingShareApiKey = defineKey<IncomingShareApi>("deskfleet:sdk:incoming-share", {
  exclusive: true,
})
