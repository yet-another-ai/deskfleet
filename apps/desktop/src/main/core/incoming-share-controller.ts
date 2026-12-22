import { randomUUID } from "node:crypto"
import { lstat, readdir, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, isAbsolute, join } from "node:path"
import type { IncomingShare } from "@deskfleet/client/incoming-share"

export const MAC_SHARE_EXTENSION_BUNDLE_ID = "io.github.yet-another-ai.deskfleet.ShareExtension"

const MAX_SHARED_FILES = 50
const STALE_SHARE_MAX_AGE_MS = 24 * 60 * 60 * 1000
const BATCH_ID_PATTERN = /^DeskFleetShare-[0-9a-f-]{1,64}$/iu
const CLI_SHARE_ID_PATTERN = /^cli-[0-9a-f-]{1,64}$/iu

export interface IncomingShareControllerOptions {
  readonly onChange?: () => void
  readonly batchRoots?: readonly string[]
  readonly now?: () => number
}

export function isIncomingShareBatchId(value: unknown): value is string {
  return typeof value === "string" && BATCH_ID_PATTERN.test(value)
}

function isValidShareId(value: unknown): value is string {
  return typeof value === "string" && (BATCH_ID_PATTERN.test(value) || CLI_SHARE_ID_PATTERN.test(value))
}

export function defaultAllowedBatchRoots(): string[] {
  return [
    join(tmpdir(), MAC_SHARE_EXTENSION_BUNDLE_ID),
    join(homedir(), "Library", "Containers", MAC_SHARE_EXTENSION_BUNDLE_ID, "Data", "tmp"),
  ]
}

/**
 * Owns macOS Share Extension handoff batches in the main process. Accepts only
 * a validated batch ID under the sandboxed Share Extension temp container and
 * serves regular non-symlink files in place without a second copy.
 */
export class IncomingShareController {
  readonly #onChange?: () => void
  readonly #roots: readonly string[]
  readonly #now: () => number
  readonly #pending: IncomingShare[] = []
  readonly #active = new Map<string, string>()
  #closed = false

  constructor(options: IncomingShareControllerOptions = {}) {
    this.#onChange = options.onChange
    this.#roots = options.batchRoots ?? defaultAllowedBatchRoots()
    this.#now = options.now ?? (() => Date.now())
    void this.sweepStale().catch(() => {})
  }

  async #findBatchDir(batch: string): Promise<string | undefined> {
    for (const root of this.#roots) {
      const candidate = join(root, batch)
      const stat = await lstat(candidate).catch(() => undefined)
      if (stat?.isDirectory()) return candidate
    }
    return undefined
  }

  async importBatch(batch: string): Promise<void> {
    if (this.#closed) throw new Error("Incoming shares are closed")
    if (!isIncomingShareBatchId(batch)) throw new Error("Invalid incoming share batch")
    if (this.#active.has(batch)) return

    const batchDir = await this.#findBatchDir(batch)
    if (!batchDir) throw new Error("Incoming share batch is unavailable")

    const entries = (await readdir(batchDir)).sort()
    const files: IncomingShare["files"] = []
    for (const name of entries) {
      const fullPath = join(batchDir, name)
      const stat = await lstat(fullPath).catch(() => undefined)
      if (!stat?.isFile()) throw new Error("Shared file is unavailable")
      files.push({ id: `${files.length}-${name}`, name, size: stat.size, path: fullPath })
      if (files.length > MAX_SHARED_FILES) throw new Error("Too many shared files")
    }
    if (files.length === 0) throw new Error("Incoming share batch has no supported files")

    this.#active.set(batch, batchDir)
    this.#pending.push({ id: batch, createdAt: new Date(this.#now()).toISOString(), files })
    this.#onChange?.()
  }

  /**
   * Queues local file paths handed to the desktop app via OS CLI integration
   * (Windows SendTo, Linux `.desktop` actions). Files are referenced in place
   * with zero copies and never deleted on discard.
   */
  async importPaths(paths: readonly string[]): Promise<void> {
    if (this.#closed) throw new Error("Incoming shares are closed")
    if (paths.length === 0) throw new Error("No shared files were provided")
    if (paths.length > MAX_SHARED_FILES) throw new Error("Too many shared files")

    const files: IncomingShare["files"] = []
    const seen = new Set<string>()
    for (const raw of paths) {
      const fullPath = raw.trim()
      if (!fullPath || fullPath.includes("\0") || !isAbsolute(fullPath) || seen.has(fullPath)) continue
      seen.add(fullPath)
      const stat = await lstat(fullPath).catch(() => undefined)
      if (!stat?.isFile()) throw new Error("Shared file is unavailable")
      const name = basename(fullPath)
      files.push({ id: `${files.length}-${name}`, name, size: stat.size, path: fullPath })
    }
    if (files.length === 0) throw new Error("Incoming share has no supported files")

    const id = `cli-${randomUUID()}`
    this.#pending.push({ id, createdAt: new Date(this.#now()).toISOString(), files })
    this.#onChange?.()
  }

  takePending(): IncomingShare | undefined {
    return this.#pending.shift()
  }

  async discard(shareId: string): Promise<void> {
    if (!isValidShareId(shareId)) throw new Error("Invalid incoming share identifier")
    for (let i = this.#pending.length - 1; i >= 0; i--) {
      if (this.#pending[i]!.id === shareId) this.#pending.splice(i, 1)
    }
    const batchDir = this.#active.get(shareId)
    if (!batchDir) return
    this.#active.delete(shareId)
    await rm(batchDir, { recursive: true, force: true })
  }

  async sweepStale(maxAgeMs = STALE_SHARE_MAX_AGE_MS): Promise<void> {
    const cutoff = this.#now() - maxAgeMs
    for (const root of this.#roots) {
      const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isDirectory() || this.#active.has(entry.name) || !isIncomingShareBatchId(entry.name)) continue
        const fullPath = join(root, entry.name)
        const info = await lstat(fullPath).catch(() => undefined)
        if (info?.isDirectory() && info.mtimeMs < cutoff) {
          await rm(fullPath, { recursive: true, force: true }).catch(() => {})
        }
      }
    }
  }

  async close(): Promise<void> {
    this.#closed = true
    await Promise.allSettled([...this.#active.keys()].map(id => this.discard(id)))
    this.#pending.length = 0
  }
}
