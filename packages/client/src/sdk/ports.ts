import { defineKey } from "injeca"
import type { PortsApi } from "../ports.ts"

/**
 * Exclusive client SDK capability for loopback TCP port forwarding.
 * Provided on Desktop (over plugin Eventa IPC) and Capacitor mobile (over native FFI bridge);
 * absent on pure Web browsers.
 */
export const portsApiKey = defineKey<PortsApi>("deskfleet:sdk:ports", {
  exclusive: true,
})
