import { randomUUID } from "node:crypto"
import type { BigIntStats } from "node:fs"
import { open, stat, type FileHandle } from "node:fs/promises"
import { FILE_CHUNK_BYTES, FILE_MAX_OPEN_READS, type FileMethods, type FileReply } from "@deskfleet/protocol/files"
import { FILE_TRANSFER_IDLE_MS, type FileIdleOptions } from "./idle.ts"
import { absolutePath, fileError, text, whole } from "./paths.ts"

interface ReadSession {
  owner?: string
  path: string
  handle: FileHandle
  initial: BigIntStats
  size: number
  modifiedAt: number
  lastActivityAt: number
  idleGeneration: number
  idleTimer?: ReturnType<typeof setTimeout>
}

/** A source handle belongs to an explicit read session on one file endpoint. */
export class FileReads {
  readonly #sessions = new Map<string, ReadSession>()
  readonly #idleMs: number
  readonly #now: () => number
  readonly #enqueue: (work: () => Promise<void>) => void

  constructor(options: FileIdleOptions = {}) {
    this.#idleMs = options.idleMs ?? FILE_TRANSFER_IDLE_MS
    this.#now = options.now ?? Date.now
    this.#enqueue = options.enqueue ?? (work => { void work() })
  }

  owns(id: unknown, owner: string): boolean {
    return typeof id === "string" && this.#sessions.get(id)?.owner === owner
  }

  #touch(readId: string, session: ReadSession): void {
    session.lastActivityAt = this.#now()
    session.idleGeneration += 1
    const generation = session.idleGeneration
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => {
      this.#enqueue(async () => {
        const current = this.#sessions.get(readId)
        if (!current || current.idleGeneration !== generation) return
        await this.release({ readId }, current.owner).catch(() => {})
      })
    }, this.#idleMs)
    session.idleTimer.unref()
  }

  #clearTimer(session: ReadSession): void {
    if (!session.idleTimer) return
    clearTimeout(session.idleTimer)
    session.idleTimer = undefined
  }

  /** Stop idle expiry without releasing handles; call before draining shared file work. */
  disarmIdle(): void {
    for (const session of this.#sessions.values()) {
      session.idleGeneration += 1
      this.#clearTimer(session)
    }
  }

  async open(params: FileMethods["openRead"]["params"], owner?: string): Promise<{ readId: string }> {
    if (this.#sessions.size >= FILE_MAX_OPEN_READS) throw fileError("Too many open file reads", "busy")
    const path = absolutePath(params.path)
    if (params.modifiedAt !== undefined && (!Number.isFinite(params.modifiedAt) || params.modifiedAt < 0)) throw fileError("Invalid file timestamp", "invalid")
    const handle = await open(path, "r")
    try {
      // Native file IDs can exceed Number's integer precision on NTFS.
      const initial = await handle.stat({ bigint: true })
      if (!initial.isFile()) throw fileError("Only regular files can be read", "unsupported")
      // Preserve the protocol's numeric size and timestamp from Node itself.
      const { size, mtimeMs: modifiedAt } = await handle.stat()
      if (params.modifiedAt !== undefined && params.modifiedAt !== modifiedAt) throw fileError("Source file changed during transfer", "changed")
      const readId = randomUUID()
      const session: ReadSession = {
        owner, path, handle, initial, size, modifiedAt, lastActivityAt: this.#now(), idleGeneration: 0,
      }
      this.#sessions.set(readId, session)
      this.#touch(readId, session)
      return { readId }
    } catch (error) { await handle.close(); throw error }
  }

  async #validate(session: ReadSession): Promise<void> {
    const current = await stat(session.path, { bigint: true })
    const initial = session.initial
    if (current.dev !== initial.dev || current.ino !== initial.ino || current.size !== initial.size || current.mtimeNs !== initial.mtimeNs) {
      throw fileError("Source file changed during transfer", "changed")
    }
  }

  async read(params: FileMethods["read"]["params"], owner?: string): Promise<FileReply<{ bytes: number }>> {
    const offset = whole(params.offset, "read offset"), length = whole(params.length, "read length")
    if (!length || length > FILE_CHUNK_BYTES) throw fileError("Invalid file chunk size", "invalid")
    const owned = params.readId === undefined
    const readId = owned ? (await this.open(params, owner)).readId : text(params.readId, "read ID")
    const session = this.#sessions.get(readId)
    if (!session || session.owner !== owner) throw fileError("File read was not found", "not_found")
    // Renew before work so a queued attempt still defeats an idle expiry that
    // fired while this call waited on the shared file queue.
    this.#touch(readId, session)
    try {
      if (absolutePath(params.path) !== session.path) throw fileError("File read path does not match its session", "invalid")
      if (params.modifiedAt !== undefined && params.modifiedAt !== session.modifiedAt) throw fileError("Source file changed during transfer", "changed")
      if (offset > session.size) throw fileError("Read offset exceeds file size", "invalid")
      const buffer = Buffer.alloc(Math.min(length, session.size - offset))
      const { bytesRead } = await session.handle.read(buffer, 0, buffer.length, offset)
      // No bytes leave the endpoint until the path still identifies the original
      // file with the metadata captured when this read session opened.
      await this.#validate(session)
      return { value: { bytes: bytesRead }, data: buffer.subarray(0, bytesRead) }
    } finally { if (owned) await this.release({ readId }, owner) }
  }

  async release(params: FileMethods["closeRead"]["params"], owner?: string): Promise<null> {
    const readId = text(params.readId, "read ID")
    const session = this.#sessions.get(readId)
    if (!session || session.owner !== owner) return null
    this.#sessions.delete(readId)
    this.#clearTimer(session)
    try { await this.#validate(session) }
    finally { await session.handle.close() }
    return null
  }

  async close(): Promise<void> {
    const sessions = [...this.#sessions.values()]
    this.#sessions.clear()
    for (const session of sessions) this.#clearTimer(session)
    await Promise.all(sessions.map(session => session.handle.close()))
  }
}
