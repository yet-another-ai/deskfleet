import { readdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { FileCallOptions, FileEndpoint, FileMethod, FileMethods, FileReply } from "@deskfleet/protocol/files"
import { type FileIdleOptions } from "./idle.ts"
import { absolutePath, defaultDirectory, fileEntry, fileError, fileRoots, sessionResourcePath } from "./paths.ts"
import { FileReads } from "./reads.ts"
import { FileUploads } from "./uploads.ts"

export { FILE_TRANSFER_IDLE_MS } from "./idle.ts"

/** Machine-local file access shared by authorized peers and the local desktop host. */
export class FilesService implements FileEndpoint {
  readonly #sessionDirectory?: (sessionId: string) => Promise<string>
  readonly #attachmentGrant?: (path: string) => string
  readonly #uploads: FileUploads
  readonly #reads: FileReads
  #running: Promise<unknown> = Promise.resolve()
  #closed = false

  constructor(
    sessionDirectory?: (sessionId: string) => Promise<string>,
    sessionAttachmentDirectory?: (sessionId: string) => Promise<string>,
    draftAttachmentDirectory?: (draftId: string) => Promise<string>,
    attachmentGrant?: (path: string) => string,
    options: FileIdleOptions = {},
  ) {
    this.#attachmentGrant = attachmentGrant
    this.#sessionDirectory = sessionDirectory
    const idle: FileIdleOptions = {
      idleMs: options.idleMs,
      now: options.now,
      enqueue: work => {
        if (this.#closed) return
        this.#running = this.#running.then(work).catch(() => {})
      },
    }
    this.#reads = new FileReads(idle)
    this.#uploads = new FileUploads(sessionAttachmentDirectory, draftAttachmentDirectory, idle)
  }

  ownsCleanup(method: unknown, params: Record<string, unknown> | undefined, owner: string): boolean {
    return (method === "closeRead" && this.#reads.owns(params?.readId, owner))
      || (method === "abort" && this.#uploads.owns(params?.transferId, owner))
  }

  call<M extends FileMethod>(method: M, params: FileMethods[M]["params"], data?: Uint8Array, options?: FileCallOptions & { owner?: string }): Promise<FileReply<FileMethods[M]["result"]>> {
    if (this.#closed) return Promise.reject(fileError("File connection is closed", "closed"))
    const next = this.#running.then(async () => {
      if (this.#closed) throw fileError("File connection is closed", "closed")
      options?.signal?.throwIfAborted()
      if (!params || typeof params !== "object" || Array.isArray(params)) throw fileError("Invalid file request", "invalid")
      if (method !== "write" && data?.byteLength) throw fileError("Unexpected file data", "invalid")
      return this.#call(method, params, data, options?.owner)
    })
    this.#running = next.catch(() => {})
    return next as Promise<FileReply<FileMethods[M]["result"]>>
  }

  async #call(method: FileMethod, params: FileMethods[FileMethod]["params"], data?: Uint8Array, owner?: string): Promise<FileReply<unknown>> {
    switch (method) {
      case "list": {
        const request = params as FileMethods["list"]["params"]
        if (request.strict !== undefined && typeof request.strict !== "boolean") throw fileError("Invalid listing mode", "invalid")
        const directory = await fileEntry(absolutePath(request.path ?? defaultDirectory()))
        if (directory.kind !== "directory") throw fileError("Path is not a directory", "invalid")
        const path = directory.path
        const entries = []
        for (const item of await readdir(path, { withFileTypes: true })) {
          try {
            const entry = await fileEntry(join(path, item.name))
            if (this.#attachmentGrant && entry.kind === "file") entry.attachmentGrant = this.#attachmentGrant(entry.path)
            entries.push(entry)
          }
          catch (error) {
            if (request.strict) throw error
            if (["unsupported", "ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) continue
            throw error
          }
        }
        entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1)
        const parent = dirname(path)
        return { value: { path, parentPath: parent === path ? null : parent, homePath: defaultDirectory(), roots: await fileRoots(), entries } }
      }
      case "stat": return { value: await fileEntry(absolutePath((params as FileMethods["stat"]["params"]).path)) }
      case "resolve": {
        const request = params as FileMethods["resolve"]["params"]
        return { value: await fileEntry(await sessionResourcePath(request.sessionId, request.uri, this.#sessionDirectory, request.basePath)) }
      }
      case "openRead": return { value: await this.#reads.open(params as FileMethods["openRead"]["params"], owner) }
      case "read": return this.#reads.read(params as FileMethods["read"]["params"], owner)
      case "closeRead": return { value: await this.#reads.release(params as FileMethods["closeRead"]["params"], owner) }
      case "begin": return { value: await this.#uploads.begin(params as FileMethods["begin"]["params"], owner) }
      case "mkdir": return { value: await this.#uploads.mkdir(params as FileMethods["mkdir"]["params"], owner) }
      case "write": return { value: await this.#uploads.write(params as FileMethods["write"]["params"], data, owner) }
      case "finish": return { value: await this.#uploads.finish(params as FileMethods["finish"]["params"], owner) }
      case "commit": {
        const value = await this.#uploads.commit(params as FileMethods["commit"]["params"], owner)
        if (this.#attachmentGrant && !value.skipped) value.attachmentGrant = this.#attachmentGrant(value.path)
        return { value }
      }
      case "abort": return { value: await this.#uploads.abort(params as FileMethods["abort"]["params"], owner) }
      default: throw fileError("Unknown file operation", "invalid")
    }
  }

  async close(): Promise<void> {
    this.#closed = true
    // Drop idle timers before draining so expiry cannot enqueue after this await starts.
    this.#reads.disarmIdle()
    this.#uploads.disarmIdle()
    await this.#running
    await Promise.all([this.#reads.close(), this.#uploads.close()])
  }
}
