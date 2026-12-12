import { FILE_CHUNK_BYTES, FILE_PIPELINE_CHUNKS, type FileEndpoint, type FileEntry, type FileReply } from "@deskfleet/protocol/files"

export { FILE_PIPELINE_CHUNKS } from "@deskfleet/protocol/files"

export interface ChunkLimiter {
  readonly signal: AbortSignal
  acquire(): void | Promise<void>
  release(): void
  abort(error?: unknown): void
}

export function createChunkLimiter(limit = FILE_PIPELINE_CHUNKS): ChunkLimiter {
  const stop = new AbortController()
  let active = 0
  const waiters: Array<() => void> = []
  return {
    signal: stop.signal,
    acquire() {
      if (stop.signal.aborted || active < limit) {
        active++
        return
      }
      return (async () => {
        while (!stop.signal.aborted && active >= limit) {
          await new Promise<void>(resolve => { waiters.push(resolve) })
        }
        active++
      })()
    },
    release() {
      active--
      waiters.shift()?.()
    },
    abort(error) {
      if (stop.signal.aborted) return
      stop.abort(error)
      for (const wake of waiters.splice(0)) wake()
    },
  }
}

export async function copyFileChunks(options: {
  source: FileEndpoint; destination: FileEndpoint; file: FileEntry; transferId: string; path: string
  limiter?: ChunkLimiter; check(): void; progress(bytes: number): void
}): Promise<void> {
  const { source, destination, file, transferId, path } = options
  const limiter = options.limiter ?? createChunkLimiter()
  const request = { signal: limiter.signal }
  const active = new Set<Promise<void>>()
  let submitting = Promise.resolve()
  // Stop all files sharing the window before draining this file's outstanding IO.
  const fail = (error: unknown) => limiter.abort(error)
  const check = () => { options.check(); limiter.signal.throwIfAborted() }
  check()
  const { readId } = (await source.call("openRead", { path: file.path, modifiedAt: file.modifiedAt }, undefined, request)).value

  // Validate reads as they arrive, even when an earlier offset is still pending.
  async function read(offset: number, length: number): Promise<Uint8Array | undefined> {
    if (!length) return new Uint8Array()
    try {
      const chunk = await source.call("read", { path: file.path, offset, length, modifiedAt: file.modifiedAt, readId }, undefined, request)
      if (!chunk.data || chunk.data.byteLength !== length || chunk.value.bytes !== length) throw new Error(`File changed during transfer: ${file.name}`)
      return chunk.data
    } catch (error) { fail(error) }
  }

  function queue(offset: number, length: number): void {
    const reading = read(offset, length)
    let writing: Promise<FileReply<{ bytes: number }>> | undefined
    const submitted = submitting.then(async () => {
      const data = await reading
      check()
      // Submit writes in offset order, but let the next chunk enter the channel
      // before this acknowledgement returns. Receivers serialize disk mutations.
      writing = destination.call("write", { transferId, path, offset }, data, request)
      void writing.catch(fail)
    })
    submitting = submitted.catch(fail)
    const completed = submitted.then(async () => {
      const written = await writing!
      if (written.value.bytes !== length) throw new Error("Receiver did not confirm the complete chunk")
      check(); options.progress(length)
    }).catch(fail).finally(() => {
      active.delete(completed)
      limiter.release()
    })
    active.add(completed)
  }

  try {
    // An empty file still needs its zero-byte write before finish.
    let offset = 0
    do {
      check()
      const waiting = limiter.acquire()
      if (waiting) {
        await waiting
        try { check() }
        catch (error) { limiter.release(); throw error }
      }
      const length = Math.min(FILE_CHUNK_BYTES, file.size - offset)
      queue(offset, length)
      offset += length
    } while (offset < file.size)
    await Promise.all(active)
    check()
  } catch (error) {
    fail(error)
    throw error
  } finally {
    // No finish/commit/next item may race requests from this file, even on error.
    await Promise.all(active)
    try { await source.call("closeRead", { readId }) }
    catch (error) { if (!limiter.signal.aborted) throw error }
  }
}

export async function writeBufferChunks(options: {
  destination: FileEndpoint; data: Uint8Array; transferId: string; path?: string; signal?: AbortSignal
  check(): void; progress(bytes: number): void
}): Promise<void> {
  const { destination, data, transferId, path = "", signal } = options
  const active = new Set<Promise<void>>()
  const stop = new AbortController()
  const request = { signal: stop.signal }
  let available: (() => void) | undefined
  let submitting = Promise.resolve()
  const fail = (error: unknown) => stop.abort(error)
  const check = () => { options.check(); stop.signal.throwIfAborted() }
  const wake = () => { available?.(); available = undefined }
  const cancel = () => { fail(signal?.reason); wake() }
  signal?.throwIfAborted()
  signal?.addEventListener("abort", cancel, { once: true })

  function queue(offset: number, length: number): void {
    const chunk = data.subarray(offset, offset + length)
    let writing: Promise<FileReply<{ bytes: number }>> | undefined
    const submitted = submitting.then(() => {
      check()
      writing = destination.call("write", { transferId, path, offset }, chunk, request)
      void writing.catch(fail)
    })
    submitting = submitted.catch(fail)
    const completed = submitted.then(async () => {
      const written = await writing!
      if (written.value.bytes !== length) throw new Error("Receiver did not confirm the complete chunk")
      check(); options.progress(length)
    }).catch(fail).finally(() => {
      active.delete(completed)
      wake()
    })
    active.add(completed)
  }

  try {
    let offset = 0
    do {
      check()
      const length = Math.min(FILE_CHUNK_BYTES, data.byteLength - offset)
      queue(offset, length)
      offset += length
      if (active.size >= FILE_PIPELINE_CHUNKS) await new Promise<void>(resolve => { available = resolve; if (signal?.aborted) wake() })
    } while (offset < data.byteLength)
    await Promise.all(active)
    check()
  } catch (error) {
    fail(error)
    throw error
  } finally {
    signal?.removeEventListener("abort", cancel)
    await Promise.all(active)
  }
}
