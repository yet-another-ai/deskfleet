import { shallowRef } from "vue"
import type { IncomingShareFile } from "@deskfleet/client/incoming-share"

export interface PendingSessionShare {
  shareId: string
  teamId: string
  machineId: string
  sessionId: string
  files: IncomingShareFile[]
  message: string
}

/** Handed from the account-level share dialog to the selected Session surface. */
export const pendingSessionShare = shallowRef<PendingSessionShare | undefined>(undefined)

export function setPendingSessionShare(target: PendingSessionShare | undefined): void {
  pendingSessionShare.value = target
}

export function takePendingSessionShare(
  teamId: string | undefined,
  machineId: string | undefined,
  sessionId: string | undefined,
): PendingSessionShare | undefined {
  const current = pendingSessionShare.value
  if (!current || !teamId || !machineId || !sessionId) return undefined
  if (current.teamId !== teamId || current.machineId !== machineId || current.sessionId !== sessionId) return undefined
  pendingSessionShare.value = undefined
  return current
}
