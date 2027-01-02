import { FILE_CHUNK_BYTES, FILE_PREVIEW_BYTES, type FileEndpoint, type FileEntry, type FileMethods } from "@deskfleet/protocol/files"
import {
  fileMimeType, filePathToUri, isStreamableMedia,
  type FileAttachmentUploadOptions, type FileAttachmentUploadRequest, type FileAttachmentUploadResult,
  type FileConflict, type FileListing, type FileMediaResource, type FileReadResourceOptions,
  type FileResourceRequest, type FilesApi, type FileTarget, type FileTransfer, type FileTransferRequest,
} from "./files.ts"
import { copyFileChunks, createChunkLimiter, writeBufferChunks } from "./file-pipeline.ts"
import { mediaResponse, type FileMediaSource } from "./file-media.ts"

const FOLDER_DIRECTORY_CONCURRENCY = 16
const FOLDER_FILE_CONCURRENCY = 8
const PREVIEW_PIPELINE_CHUNKS = 16
const targetKey = (target: FileTarget) => target.kind === "local" ? `local/${target.grantId ?? ""}` : `${target.teamId}/${target.machineId}`
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error)
interface Job { value: FileTransfer; conflict: FileConflict; cancelled: boolean; committing?: boolean; stop: AbortController; run?: Promise<void>; abort?: () => Promise<void> }
interface ManifestEntry { file: FileEntry; relative: string }
type MediaUrl = (id: string, size: number) => string | null | Promise<string | null>

function immutableLocation({ path, target }: FileTransfer["source"]): FileTransfer["source"] {
  return Object.freeze({ path, target: Object.freeze({ ...target }) })
}

async function runBounded<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return
  let next = 0, failure: { error: unknown } | undefined
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failure && next < items.length) {
      const item = items[next++]!
      try { await worker(item) }
      catch (error) { failure ??= { error } }
    }
  }))
  if (failure) throw failure.error
}

/** The app/account owns this queue; closing a view never interrupts a transfer. */
export class FileTransferManager implements FilesApi {
  readonly #factory: (target: FileTarget) => Promise<FileEndpoint>
  readonly #choose: (purpose?: "download") => Promise<FileListing | null>
  readonly #unlimitedPreview?: (target: FileTarget) => Promise<boolean>
  readonly #mediaUrl?: MediaUrl
  readonly #media = new Map<string, FileMediaSource>()
  readonly #mediaReads = createChunkLimiter(PREVIEW_PIPELINE_CHUNKS)
  readonly #endpoints = new Map<string, Promise<FileEndpoint>>()
  readonly #jobs: Job[] = []
  readonly #listeners = new Set<(transfers: FileTransfer[]) => void>()
  #draining: Promise<void> | undefined
  #closed = false

  constructor(options: {
    endpoint(target: FileTarget): Promise<FileEndpoint>
    chooseLocalDirectory(purpose?: "download"): Promise<FileListing | null>
    /** Host-owned policy; callers cannot raise the preview limit through FilesApi. */
    unlimitedPreview?(target: FileTarget): Promise<boolean>
    /** The host provides an opaque URL routed back to this document's manager. */
    mediaUrl?: MediaUrl
  }) {
    this.#factory = options.endpoint
    this.#choose = options.chooseLocalDirectory
    this.#unlimitedPreview = options.unlimitedPreview
    this.#mediaUrl = options.mediaUrl
  }

  async #endpoint(target: FileTarget): Promise<FileEndpoint> {
    if (this.#closed) throw new Error("File transfers are closed")
    const key = targetKey(target)
    let endpoint = this.#endpoints.get(key)
    if (!endpoint) {
      endpoint = this.#factory(target)
      this.#endpoints.set(key, endpoint)
      void endpoint.catch(() => { if (this.#endpoints.get(key) === endpoint) this.#endpoints.delete(key) })
    }
    return endpoint
  }

  async list(target: FileTarget, path?: string): Promise<FileListing> {
    return (await (await this.#endpoint(target)).call("list", path === undefined ? {} : { path })).value
  }
  chooseLocalDirectory(): Promise<FileListing | null> { return this.#choose() }
  async transfers(): Promise<FileTransfer[]> { return this.#snapshot() }
  onChanged(listener: (transfers: FileTransfer[]) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }
  #snapshot(): FileTransfer[] { return structuredClone(this.#jobs.map(job => job.value)) }
  #emit(): void {
    // Locations are immutable. Snapshot just the mutable fields and share
    // completed rows without retaining a second copy of the queue.
    for (const listener of this.#listeners) {
      listener(this.#jobs.map(({ value }) => value.state === "completed" ? value : { ...value }))
    }
  }

  async enqueue(request: FileTransferRequest): Promise<string> {
    if (this.#closed) throw new Error("File transfers are closed")
    const name = request.source.path.split(/[\\/]/u).filter(Boolean).at(-1) ?? request.source.path
    const job: Job = {
      value: { id: crypto.randomUUID(), name, kind: request.kind ?? "file", source: immutableLocation(request.source), destination: immutableLocation(request.destination), state: "queued", transferredBytes: 0, totalBytes: null, bytesPerSecond: 0 },
      conflict: request.conflict ?? "ask", cancelled: false, stop: new AbortController(),
    }
    this.#jobs.push(job)
    this.#emit()
    this.#drain()
    return job.value.id
  }

  #job(id: string): Job {
    const job = this.#jobs.find(job => job.value.id === id)
    if (!job) throw new Error("Unknown file transfer")
    return job
  }
  /** A daemon's commit may publish atomically before its reply arrives. Only
   * report cancellation if we stopped the job before dispatching that call. */
  async cancelBeforeCommit(id: string): Promise<boolean> {
    const job = this.#job(id)
    if (job.committing || !["queued", "preparing", "transferring"].includes(job.value.state)) {
      await job.run
      return false
    }
    await this.cancel(id)
    return true
  }
  async cancel(id: string): Promise<void> {
    const job = this.#job(id)
    if (job.cancelled || ["completed", "cancelled"].includes(job.value.state)) return job.run
    job.cancelled = true
    job.stop.abort()
    // A commit already in flight may still win. Keep the row active until
    // the destination confirms publication or the abort takes effect.
    if (!job.committing) {
      job.value.state = "cancelled"
      job.value.bytesPerSecond = 0
      this.#emit()
    }
    // The receiver may still be publishing browser files after all network bytes
    // arrived. Abort immediately instead of waiting for that copy to finish.
    await Promise.all([job.run, job.abort?.().catch(() => {})])
  }
  async retry(id: string, conflict?: FileConflict): Promise<void> {
    const job = this.#job(id)
    if (!["failed", "cancelled", "conflict"].includes(job.value.state)) throw new Error("This transfer is still active")
    const attempt = job.stop
    await job.run
    if (this.#closed) throw new Error("File transfers are closed")
    // Two windows may have retried the same attempt during cleanup.
    if (job.stop !== attempt || !["failed", "cancelled", "conflict"].includes(job.value.state)) return
    job.cancelled = false
    job.stop = new AbortController()
    job.conflict = conflict ?? job.conflict
    Object.assign(job.value, { state: "queued", transferredBytes: 0, totalBytes: null, bytesPerSecond: 0, error: undefined })
    this.#emit()
    this.#drain()
  }

  #drain(): void {
    if (this.#draining || this.#closed) return
    this.#draining = (async () => {
      let job: Job | undefined
      while (!this.#closed && (job = this.#jobs.find(job => job.value.state === "queued"))) {
        job.run = this.#copy(job)
        await job.run
        job.run = undefined
      }
    })().finally(() => { this.#draining = undefined; if (!this.#closed && this.#jobs.some(job => job.value.state === "queued")) this.#drain() })
  }
  #check(job: Job): void { if (job.cancelled || this.#closed) throw new Error("Transfer cancelled") }

  async #scan(endpoint: FileEndpoint, root: FileEntry, job: Job): Promise<ManifestEntry[]> {
    this.#check(job)
    const limiter = createChunkLimiter(FOLDER_DIRECTORY_CONCURRENCY)
    const abortLimiter = () => limiter.abort()
    job.stop.signal.addEventListener("abort", abortLimiter, { once: true })
    const visit = async (file: FileEntry, relative: string): Promise<ManifestEntry[]> => {
      if (file.kind === "file") return [{ file, relative }]
      await limiter.acquire()
      let listing: FileListing
      try {
        if (limiter.signal.aborted) return []
        listing = (await endpoint.call("list", { path: file.path, strict: true }, undefined, { signal: limiter.signal })).value
        if (limiter.signal.aborted) return []
        for (const entry of listing.entries) {
          if (!entry.name || /[\\/:]/u.test(entry.name) || entry.name === "." || entry.name === "..") {
            throw new Error(`Cannot transfer this filename: ${entry.name}`)
          }
        }
      } catch (error) {
        // Let Promise.all drain sibling listings before a retry can start.
        limiter.abort(error)
        return []
      } finally { limiter.release() }
      const children = await Promise.all(listing.entries.map(entry =>
        visit(entry, relative ? `${relative}/${entry.name}` : entry.name),
      ))
      return [{ file, relative }, ...children.flat()]
    }
    try {
      const manifest = await visit(root, "")
      limiter.signal.throwIfAborted()
      return manifest
    }
    finally { job.stop.signal.removeEventListener("abort", abortLimiter) }
  }

  async #copy(job: Job): Promise<void> {
    let destination: FileEndpoint | undefined
    let transferId: string | undefined
    let failedState: "failed" | "conflict" | undefined
    let lastTime = performance.now(), lastBytes = 0
    const sample = () => {
      const now = performance.now(), elapsed = now - lastTime
      if (elapsed < 250) return
      const speed = (job.value.transferredBytes - lastBytes) * 1000 / elapsed
      job.value.bytesPerSecond = job.value.bytesPerSecond ? job.value.bytesPerSecond * .65 + speed * .35 : speed
      lastTime = now; lastBytes = job.value.transferredBytes
      this.#emit()
    }
    try {
      job.value.state = "preparing"; this.#emit()
      const source = await this.#endpoint(job.value.source.target)
      destination = await this.#endpoint(job.value.destination.target)
      this.#check(job)
      const root = (await source.call("stat", { path: job.value.source.path })).value
      job.value.name = root.name; job.value.kind = root.kind
      if (source === destination || (job.value.source.target.kind === "local" && job.value.destination.target.kind === "local")) {
        const directory = (await destination.call("list", { path: job.value.destination.path })).value.path
        const normalize = (path: string) => {
          const result = path.replaceAll("\\", "/").replace(/\/+$/u, "")
          return /^[a-z]:/iu.test(result) ? result.toLowerCase() : result
        }
        const sourcePath = normalize(root.path), targetPath = normalize(directory)
        if (root.kind === "directory" ? targetPath === sourcePath || targetPath.startsWith(`${sourcePath}/`) : normalize(`${directory}/${root.name}`) === sourcePath) throw new Error("A file or folder cannot be copied into itself")
      }
      const manifest = await this.#scan(source, root, job)
      const total = manifest.reduce((total, entry) => total + (entry.file.kind === "file" ? entry.file.size : 0), 0)
      if (!Number.isSafeInteger(total)) throw new Error("Transfer size exceeds the supported range")
      job.value.totalBytes = total
      this.#check(job)
      const started = (await destination.call("begin", { directory: job.value.destination.path, name: root.name, kind: root.kind, conflict: job.conflict })).value
      transferId = started.transferId || undefined
      if (transferId) {
        const receiver = destination, id = transferId
        let cleanup: Promise<void> | undefined
        job.abort = () => cleanup ??= receiver.call("abort", { transferId: id }).then(() => {})
      }
      this.#check(job)
      if (started.skipped) { job.value.state = "cancelled"; return }
      if (!transferId) throw new Error("Receiver did not open the transfer")
      job.value.state = "transferring"; this.#emit()
      lastTime = performance.now()
      const receiver = destination, activeTransferId = transferId
      const directoriesByDepth = new Map<number, ManifestEntry[]>()
      const files: ManifestEntry[] = []
      for (const entry of manifest) {
        if (entry.file.kind === "directory") {
          const depth = entry.relative ? entry.relative.split("/").length : 0
          let level = directoriesByDepth.get(depth)
          if (!level) { level = []; directoriesByDepth.set(depth, level) }
          level.push(entry)
        } else files.push(entry)
      }
      for (const depth of [...directoriesByDepth.keys()].sort((a, b) => a - b)) {
        await runBounded(directoriesByDepth.get(depth)!, FOLDER_DIRECTORY_CONCURRENCY, async entry => {
          this.#check(job)
          await receiver.call("mkdir", { transferId: activeTransferId, path: entry.relative })
        })
      }
      const limiter = createChunkLimiter()
      const abortLimiter = () => limiter.abort()
      job.stop.signal.addEventListener("abort", abortLimiter, { once: true })
      const check = () => this.#check(job)
      try {
        await runBounded(files, FOLDER_FILE_CONCURRENCY, async entry => {
          try {
            await copyFileChunks({
              source, destination: receiver, transferId: activeTransferId, file: entry.file, path: entry.relative,
              limiter, check,
              progress: bytes => { job.value.transferredBytes += bytes; sample() },
            })
            check()
            limiter.signal.throwIfAborted()
            await receiver.call("finish", { transferId: activeTransferId, path: entry.relative, size: entry.file.size }, undefined, { signal: limiter.signal })
          } catch (error) {
            limiter.abort(error)
            throw limiter.signal.reason
          }
        })
      } finally {
        job.stop.signal.removeEventListener("abort", abortLimiter)
      }
      this.#check(job)
      job.committing = true
      const committed = await destination.call("commit", { transferId })
      transferId = undefined
      if (!committed.value.skipped) job.value.destinationPath = committed.value.path
      job.value.state = committed.value.skipped ? "cancelled" : "completed"
    } catch (error) {
      // A lost commit reply can mean the file already exists. The next
      // begin must recheck the destination before renaming or replacing.
      if (job.committing) job.conflict = "ask"
      if (job.cancelled || this.#closed) {
        job.value.state = "cancelled"
        if (error instanceof Error && "code" in error && error.code === "partial_copy") job.value.error = reasonOf(error)
      }
      else {
        failedState = error instanceof Error && "code" in error && error.code === "conflict" ? "conflict" : "failed"
        job.value.error = reasonOf(error)
      }
    } finally {
      if (transferId) {
        try { await job.abort?.() }
        catch (error) { if (!this.#closed) job.value.error = [job.value.error, `Partial transfer cleanup failed: ${reasonOf(error)}`].filter(Boolean).join("; ") }
      }
      job.abort = undefined
      job.committing = false
      job.value.bytesPerSecond = 0
      // A terminal failure observed through transfers() also means receiver
      // cleanup has settled, including any cleanup error reported above.
      if (failedState) job.value.state = job.cancelled || this.#closed ? "cancelled" : failedState
      if (job.value.state === "completed") Object.freeze(job.value)
      this.#emit()
    }
  }

  #resolveParams(request: FileResourceRequest): FileMethods["resolve"]["params"] {
    const params: FileMethods["resolve"]["params"] = { sessionId: request.sessionId, uri: request.uri }
    if (request.basePath !== undefined) params.basePath = request.basePath
    return params
  }
  async resolveResource(request: FileResourceRequest): Promise<FileEntry> {
    return (await (await this.#endpoint(request.target)).call("resolve", this.#resolveParams(request))).value
  }
  async openMedia(request: FileResourceRequest): Promise<FileMediaResource | null> {
    if (!this.#mediaUrl || request.target.kind !== "machine" || !globalThis.crypto?.randomUUID) return null
    const endpoint = await this.#endpoint(request.target)
    const file = (await endpoint.call("resolve", this.#resolveParams(request))).value
    if (file.kind !== "file" || !isStreamableMedia(file.name)) return null
    if (!Number.isSafeInteger(file.size) || file.size < 0 || !Number.isFinite(file.modifiedAt)) throw new Error("Invalid media metadata")
    const id = crypto.randomUUID()
    const url = await this.#mediaUrl(id, file.size)
    if (this.#closed) throw new Error("File transfers are closed")
    if (!url) return null
    const mimeType = fileMimeType(file.name)
    this.#media.set(id, { file, endpoint, mimeType, lifetime: new AbortController() })
    return { id, url, name: file.name, mimeType }
  }
  async mediaResponse(id: string, request: Request): Promise<Response> {
    const source = this.#media.get(id)
    if (!source) return new Response(null, { status: 404 })
    return mediaResponse(source, request, this.#mediaReads)
  }
  async releaseMedia(id: string): Promise<void> {
    const source = this.#media.get(id)
    this.#media.delete(id)
    source?.lifetime.abort()
  }
  async readResource(request: FileResourceRequest, options?: FileReadResourceOptions): Promise<{ data: Uint8Array; name: string; mimeType: string }> {
    const endpoint = await this.#endpoint(request.target)
    const file = (await endpoint.call("resolve", this.#resolveParams(request))).value
    if (file.kind !== "file") throw new Error("Select a file to preview")
    if (file.size > FILE_PREVIEW_BYTES && !await this.#unlimitedPreview?.(request.target)) throw new Error("This file is too large to preview. Download it instead.")
    options?.onProgress?.({ transferredBytes: 0, totalBytes: file.size })
    const data = new Uint8Array(file.size)
    const { readId } = (await endpoint.call("openRead", { path: file.path, modifiedAt: file.modifiedAt })).value
    let readCompleted = false
    try {
      const offsets: number[] = []
      for (let offset = 0; offset < file.size; offset += FILE_CHUNK_BYTES) offsets.push(offset)
      let transferredBytes = 0
      await runBounded(offsets, PREVIEW_PIPELINE_CHUNKS, async offset => {
        const length = Math.min(FILE_CHUNK_BYTES, file.size - offset)
        const chunk = await endpoint.call("read", { path: file.path, offset, length, modifiedAt: file.modifiedAt, readId })
        if (!chunk.data || chunk.data.byteLength !== length) throw new Error("File changed while loading the preview")
        data.set(chunk.data, offset)
        transferredBytes += length
        options?.onProgress?.({ transferredBytes, totalBytes: file.size })
      })
      readCompleted = true
    } finally {
      try { await endpoint.call("closeRead", { readId }) }
      catch (error) { if (readCompleted) throw error }
    }
    return { data, name: file.name, mimeType: fileMimeType(file.name) }
  }
  async #downloadDestination() {
    // Browser directory pickers require the user gesture to precede network reads.
    const directory = await this.#choose("download")
    if (!directory) return null
    const target: FileTarget = { kind: "local", ...(directory.grantId ? { grantId: directory.grantId } : {}) }
    return { target, path: directory.path }
  }
  async saveResource(request: FileResourceRequest): Promise<string | null> {
    const destination = await this.#downloadDestination()
    if (!destination) return null
    const file = await this.resolveResource(request)
    return this.enqueue({ source: { target: request.target, path: file.path }, destination, kind: file.kind })
  }
  async saveBytes(name: string, data: Uint8Array): Promise<string | null> {
    const destination = await this.#downloadDestination()
    if (!destination) return null
    const result = await this.#writeFile({ target: destination.target, name, data }, { directory: destination.path })
    return result.path
  }
  async uploadAttachment(request: FileAttachmentUploadRequest, options?: FileAttachmentUploadOptions): Promise<FileAttachmentUploadResult> {
    if (Boolean(request.sessionId) === Boolean(request.draftId)) {
      throw new Error("Choose either a Session or draft attachment target")
    }
    return this.#writeFile(request, request.sessionId ? { sessionId: request.sessionId } : { draftId: request.draftId! }, options)
  }
  async #writeFile(
    request: FileAttachmentUploadRequest,
    destination: { directory: string } | { sessionId: string } | { draftId: string },
    options?: FileAttachmentUploadOptions,
  ): Promise<FileAttachmentUploadResult> {
    const check = () => {
      if (this.#closed) throw new Error("File transfers are closed")
      options?.signal?.throwIfAborted()
    }
    check()
    const sourceLocation = "source" in request ? request.source : undefined
    const source = sourceLocation ? await this.#endpoint(sourceLocation.target) : undefined
    const sourceFile = source && sourceLocation ? (await source.call("stat", { path: sourceLocation.path })).value : undefined
    if (sourceFile && sourceFile.kind !== "file") throw new Error("Select a file to attach")
    const totalBytes = sourceFile ? sourceFile.size : request.data!.byteLength
    check()
    options?.onProgress?.({ transferredBytes: 0, totalBytes })
    const endpoint = await this.#endpoint(request.target)
    check()
    const started = (await endpoint.call("begin", {
      ...destination,
      name: request.name,
      kind: "file",
      conflict: "rename",
    })).value
    const transferId = started.transferId
    if (!transferId) throw new Error("Receiver did not open the file transfer")
    try {
      let transferredBytes = 0
      const progress = (bytes: number) => {
        transferredBytes += bytes
        options?.onProgress?.({ transferredBytes, totalBytes })
      }
      if (source && sourceFile) {
        const limiter = createChunkLimiter()
        const onAbort = () => limiter.abort(options?.signal?.reason)
        options?.signal?.addEventListener("abort", onAbort, { once: true })
        try {
          await copyFileChunks({ source, destination: endpoint, file: sourceFile, transferId, path: "", limiter, check, progress })
        } finally {
          options?.signal?.removeEventListener("abort", onAbort)
        }
      } else {
        await writeBufferChunks({
          destination: endpoint,
          data: request.data!,
          transferId,
          signal: options?.signal,
          check,
          progress,
        })
      }
      check()
      await endpoint.call("finish", { transferId, path: "", size: totalBytes })
      check()
      const committed = (await endpoint.call("commit", { transferId })).value
      const name = committed.path.split(/[\\/]/u).filter(Boolean).at(-1) ?? request.name
      return { path: committed.path, uri: filePathToUri(committed.path), name, size: totalBytes, ...(committed.attachmentGrant && { attachmentGrant: committed.attachmentGrant }) }
    } catch (error) {
      await endpoint.call("abort", { transferId }).catch(() => {})
      throw error
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    for (const source of this.#media.values()) source.lifetime.abort()
    this.#media.clear()
    this.#mediaReads.abort()
    for (const job of this.#jobs) if (["queued", "preparing", "transferring"].includes(job.value.state)) { job.cancelled = true; job.stop.abort(); job.value.state = "cancelled" }
    this.#emit()
    await Promise.allSettled([...this.#endpoints.values()].map(async endpoint => (await endpoint).close()))
    await this.#draining
    this.#endpoints.clear(); this.#listeners.clear()
  }
}
