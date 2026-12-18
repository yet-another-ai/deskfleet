import type { FileTransfer } from "@deskfleet/client/files"
import { fileSize } from "./file-format.ts"

export const ACTIVE_FILE_TRANSFER_STATES = new Set<FileTransfer["state"]>(["queued", "preparing", "transferring", "conflict"])
export const TERMINAL_FILE_TRANSFER_STATES = new Set<FileTransfer["state"]>(["completed", "failed", "cancelled"])

export function fileTransferPercent(task: FileTransfer): number {
  return task.totalBytes
    ? Math.min(100, Math.floor(task.transferredBytes / task.totalBytes * 100))
    : task.state === "completed" ? 100 : 0
}

/** Metadata discovery has no denominator yet; a waiting track covers that short interval. */
export function fileTransferBarValue(task: FileTransfer): number | undefined {
  return task.state === "preparing" || (task.state === "queued" && task.totalBytes === null)
    ? undefined
    : fileTransferPercent(task)
}

export function fileTransferByteSummary(task: FileTransfer): string {
  return task.totalBytes
    ? `${fileSize(task.transferredBytes)} / ${fileSize(task.totalBytes)}`
    : fileSize(task.transferredBytes)
}

export function fileTransferSpeed(task: FileTransfer): string {
  return task.state === "transferring" ? `${fileSize(task.bytesPerSecond)}/s` : ""
}

export function aggregateFileTransferPercent(tasks: readonly FileTransfer[]): number | undefined {
  if (!tasks.length) return undefined
  let transferred = 0
  let total = 0
  for (const task of tasks) {
    if (task.totalBytes === null) return undefined
    transferred += Math.min(task.transferredBytes, task.totalBytes)
    total += task.totalBytes
  }
  return total ? Math.floor(transferred / total * 100) : 0
}
