import { randomUUID } from "node:crypto"
import type { BigIntStats } from "node:fs"
import { link, lstat, mkdir, mkdtemp, open, rename, rm, rmdir, type FileHandle } from "node:fs/promises"
import { extname, join } from "node:path"
import { FILE_CHUNK_BYTES, type FileConflict, type FileKind, type FileMethods } from "@deskfleet/protocol/files"
import { FILE_TRANSFER_IDLE_MS, type FileIdleOptions } from "./idle.ts"
import { directoryPath, exists, fileError, text, uploadPath, whole } from "./paths.ts"

interface UploadFile { handle?: FileHandle; bytes: number; finished: boolean }
interface Upload {
  owner?: string
  stagingIdentity: BigIntStats
  directory: string; name: string; kind: FileKind; conflict: FileConflict
  staging: string; root: string; files: Map<string, UploadFile>; directories: Set<string>
  lastActivityAt: number
  idleGeneration: number
  idleTimer?: ReturnType<typeof setTimeout>
}

const conflicting = (error: unknown) => ["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")

/** Publish without replacing an entry another transfer created after begin. */
async function publish(upload: Upload, path: string): Promise<void> {
  if (upload.kind === "file") { await link(upload.root, path); return }
  if (process.platform === "win32") {
    // libuv uses MoveFileExW, which cannot replace an existing directory.
    // Unlike POSIX rename, it needs no empty destination reservation.
    try { await rename(upload.root, path) }
    catch (error) {
      if (await exists(path)) throw fileError("Destination already exists", "EEXIST")
      throw error
    }
    return
  }
  await mkdir(path)
  try { await rename(upload.root, path) }
  catch (error) {
    // Never recursively remove a reservation: another process may have added files.
    await rmdir(path).catch(() => {})
    throw error
  }
}

/** Staging belongs to one endpoint. Only a successful publication retires its backup. */
export class FileUploads {
  readonly #sessionAttachmentDirectory?: (sessionId: string) => Promise<string>
  readonly #draftAttachmentDirectory?: (draftId: string) => Promise<string>
  readonly #uploads = new Map<string, Upload>()
  readonly #pendingCleanup = new Map<string, BigIntStats>()
  readonly #idleMs: number
  readonly #now: () => number
  readonly #enqueue: (work: () => Promise<void>) => void

  constructor(
    sessionAttachmentDirectory?: (sessionId: string) => Promise<string>,
    draftAttachmentDirectory?: (draftId: string) => Promise<string>,
    options: FileIdleOptions = {},
  ) {
    this.#sessionAttachmentDirectory = sessionAttachmentDirectory
    this.#draftAttachmentDirectory = draftAttachmentDirectory
    this.#idleMs = options.idleMs ?? FILE_TRANSFER_IDLE_MS
    this.#now = options.now ?? Date.now
    this.#enqueue = options.enqueue ?? (work => { void work() })
  }

  async #attachmentDirectory(sessionId: unknown): Promise<string> {
    const id = text(sessionId, "Session ID")
    if (!this.#sessionAttachmentDirectory) throw fileError("Session attachments are unavailable", "unsupported")
    const dir = await this.#sessionAttachmentDirectory(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    return directoryPath(dir)
  }

  async #draftDirectory(draftId: unknown): Promise<string> {
    const id = text(draftId, "draft attachment ID")
    if (!this.#draftAttachmentDirectory) throw fileError("Draft attachments are unavailable", "unsupported")
    const dir = await this.#draftAttachmentDirectory(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    return directoryPath(dir)
  }

  owns(id: unknown, owner: string): boolean {
    return typeof id === "string" && this.#uploads.get(id)?.owner === owner
  }

  #touch(transferId: string, upload: Upload): void {
    upload.lastActivityAt = this.#now()
    upload.idleGeneration += 1
    const generation = upload.idleGeneration
    if (upload.idleTimer) clearTimeout(upload.idleTimer)
    upload.idleTimer = setTimeout(() => {
      this.#enqueue(async () => {
        const current = this.#uploads.get(transferId)
        if (!current || current.idleGeneration !== generation) return
        await this.abort({ transferId }, current.owner).catch(() => {})
      })
    }, this.#idleMs)
    upload.idleTimer.unref()
  }

  #clearTimer(upload: Upload): void {
    if (!upload.idleTimer) return
    clearTimeout(upload.idleTimer)
    upload.idleTimer = undefined
  }

  /** Stop idle expiry without aborting transfers; call before draining shared file work. */
  disarmIdle(): void {
    for (const upload of this.#uploads.values()) {
      upload.idleGeneration += 1
      this.#clearTimer(upload)
    }
  }

  async begin(params: FileMethods["begin"]["params"], owner?: string): Promise<FileMethods["begin"]["result"]> {
    const targets = [params.directory, params.sessionId, params.draftId].filter(value => value !== undefined)
    if (targets.length !== 1) throw fileError("Specify exactly one destination directory or attachment target", "invalid")
    const directory = params.sessionId !== undefined
      ? await this.#attachmentDirectory(params.sessionId)
      : params.draftId !== undefined
        ? await this.#draftDirectory(params.draftId)
        : await directoryPath(params.directory)
    const parts = uploadPath(params.name)
    if (parts.length !== 1) throw fileError("Select one file or folder name", "invalid")
    if (params.kind !== "file" && params.kind !== "directory") throw fileError("Invalid file kind", "invalid")
    if (!["ask", "replace", "rename", "skip"].includes(params.conflict)) throw fileError("Invalid conflict policy", "invalid")
    if (this.#uploads.size >= 32) throw fileError("Too many active transfers", "busy")
    const name = parts[0]!
    if (await exists(join(directory, name))) {
      if (params.conflict === "ask") throw fileError("An item with this name already exists", "conflict")
      if (params.conflict === "skip") return { transferId: "", skipped: true }
    }
    const staging = await mkdtemp(join(directory, ".deskfleet-transfer-"))
    const root = join(staging, "content")
    let stagingIdentity: BigIntStats
    try {
      stagingIdentity = await lstat(staging, { bigint: true })
      if (params.kind === "directory") await mkdir(root)
    } catch (error) { await rm(staging, { recursive: true, force: true }); throw error }
    const transferId = randomUUID()
    const upload: Upload = {
      owner, directory, name, kind: params.kind, conflict: params.conflict, staging, stagingIdentity, root,
      files: new Map(), directories: new Set([""]), lastActivityAt: this.#now(), idleGeneration: 0,
    }
    this.#uploads.set(transferId, upload)
    this.#touch(transferId, upload)
    return { transferId, skipped: false }
  }

  #get(id: unknown, owner?: string): Upload {
    const transferId = text(id, "transfer ID")
    const upload = this.#uploads.get(transferId)
    if (!upload || upload.owner !== owner) throw fileError("Transfer was not found", "not_found")
    // Renew on lookup so failed or no-op mutations still prove the caller is alive.
    this.#touch(transferId, upload)
    return upload
  }

  #path(upload: Upload, value: unknown): { key: string; path: string; parent: string } {
    const parts = uploadPath(value)
    if (upload.kind === "file" && parts.length) throw fileError("A file transfer has no child paths", "invalid")
    const key = parts.join("/")
    return { key, path: join(upload.root, ...parts), parent: parts.slice(0, -1).join("/") }
  }

  async mkdir(params: FileMethods["mkdir"]["params"], owner?: string): Promise<null> {
    const upload = this.#get(params.transferId, owner)
    if (upload.kind !== "directory") throw fileError("Transfer is not a directory", "invalid")
    const { key, path, parent } = this.#path(upload, params.path)
    if (upload.directories.has(key)) return null
    if (!upload.directories.has(parent)) throw fileError("Create the parent directory first", "invalid")
    await mkdir(path)
    upload.directories.add(key)
    return null
  }

  async #file(upload: Upload, relative: unknown): Promise<UploadFile> {
    const { key, path, parent } = this.#path(upload, relative)
    if (upload.kind === "directory" && !key) throw fileError("File requires a child path", "invalid")
    if (!upload.directories.has(parent)) throw fileError("Create the parent directory first", "invalid")
    let file = upload.files.get(key)
    if (!file) {
      if ([...upload.files.values()].filter(value => value.handle).length >= 64) throw fileError("Finish open files before starting more", "busy")
      file = { handle: await open(path, "wx", 0o600), bytes: 0, finished: false }
      upload.files.set(key, file)
    }
    return file
  }

  async write(params: FileMethods["write"]["params"], data?: Uint8Array, owner?: string): Promise<{ bytes: number }> {
    const upload = this.#get(params.transferId, owner)
    const offset = whole(params.offset, "write offset")
    if (!data || data.byteLength > FILE_CHUNK_BYTES) throw fileError("Invalid file chunk size", "invalid")
    const file = await this.#file(upload, params.path)
    if (file.finished || !file.handle) throw fileError("File has already finished", "invalid")
    if (offset !== file.bytes || !Number.isSafeInteger(offset + data.byteLength)) throw fileError("File chunk has an unexpected offset", "invalid")
    let written = 0
    while (written < data.byteLength) {
      const { bytesWritten } = await file.handle.write(data, written, data.byteLength - written, offset + written)
      if (!bytesWritten) throw fileError("Could not write file data")
      written += bytesWritten
      file.bytes += bytesWritten
    }
    return { bytes: written }
  }

  async finish(params: FileMethods["finish"]["params"], owner?: string): Promise<null> {
    const size = whole(params.size, "file size")
    const upload = this.#get(params.transferId, owner)
    const file = await this.#file(upload, params.path)
    if (file.bytes !== size) throw fileError("File size does not match received data", "invalid")
    await file.handle?.close()
    file.handle = undefined
    file.finished = true
    return null
  }

  async commit(params: FileMethods["commit"]["params"], owner?: string): Promise<FileMethods["commit"]["result"]> {
    const upload = this.#get(params.transferId, owner)
    if ((upload.kind === "file" && !upload.files.has("")) || [...upload.files.values()].some(file => !file.finished)) {
      throw fileError("Finish all files before completing the transfer", "invalid")
    }
    let path = join(upload.directory, upload.name)
    if (upload.conflict === "replace") {
      const backup = join(upload.staging, "previous")
      let replaced = false
      if (await exists(path)) { await rename(path, backup); replaced = true }
      try { await rename(upload.root, path) }
      catch (error) {
        if (replaced) {
          try { await rename(backup, path) }
          catch (restoreError) {
            // The previous user data is still here. Neither the caller's abort
            // nor peer shutdown may treat this directory as disposable staging.
            this.#clearTimer(upload)
            this.#uploads.delete(params.transferId)
            throw Object.assign(new Error(`Replacement failed and the original item could not be restored. Recover it from ${backup}`, {
              cause: new AggregateError([error, restoreError], "Replacement and rollback failed"),
            }), { code: "recovery_required" })
          }
        }
        throw error
      }
    } else {
      const extension = upload.kind === "file" ? extname(upload.name) : ""
      const stem = extension ? upload.name.slice(0, -extension.length) : upload.name
      for (let index = 0; ; index++) {
        if (index) path = join(upload.directory, `${stem} (${index})${extension}`)
        try { await publish(upload, path); break }
        catch (error) {
          if (!conflicting(error)) throw error
          if (upload.conflict === "rename") continue
          if (upload.conflict === "skip") { await this.abort(params, owner); return { path, skipped: true } }
          throw fileError("An item with this name already exists", "conflict")
        }
      }
    }
    this.#clearTimer(upload)
    this.#uploads.delete(params.transferId)
    // The destination is already visible. A failed cleanup must not invite a second upload.
    try { await rm(upload.staging, { recursive: true, force: true }) }
    catch (error) {
      this.#pendingCleanup.set(upload.staging, upload.stagingIdentity)
      console.warn("Could not remove staging after publishing an upload", error)
    }
    return { path }
  }

  async abort(params: FileMethods["abort"]["params"], owner?: string): Promise<null> {
    const id = text(params.transferId, "transfer ID")
    const upload = this.#uploads.get(id)
    if (!upload || upload.owner !== owner) return null
    this.#uploads.delete(id)
    this.#clearTimer(upload)
    await Promise.all([...upload.files.values()].map(file => file.handle?.close()))
    await rm(upload.staging, { recursive: true, force: true })
    return null
  }

  async close(): Promise<void> {
    const aborts = Array.from(this.#uploads, ([transferId, upload]) => this.abort({ transferId }, upload.owner))
    const retries = Array.from(this.#pendingCleanup, async ([staging, previous]) => {
      // The same path may now belong to someone else.
      const current = await lstat(staging, { bigint: true }).catch(error => {
        if (error.code !== "ENOENT") throw error
      })
      if (current?.isDirectory() && current.dev === previous.dev && current.ino === previous.ino) {
        await rm(staging, { recursive: true, force: true })
      }
      this.#pendingCleanup.delete(staging)
    })
    await Promise.all([...aborts, ...retries])
  }
}
