import { FILE_CHUNK_BYTES, FILE_PIPELINE_CHUNKS, type FileEndpoint, type FileEntry, type FileReply } from "@deskfleet/protocol/files"

export { FILE_PIPELINE_CHUNKS } from "@deskfleet/protocol/files"

export interface ChunkLimiter {
  acquire(): void | Promise<void>
  release(): void
  abort(): void
}

export function createChunkLimiter(limit = FILE_PIPELINE_CHUNKS): ChunkLimiter {
  let active = 0, aborted = false
  const waiters: Array<() => void> = []
  return {
    acquire() {
      if (aborted || active < limit) {
        active++
        return
      }
      return (async () => {
        while (!aborted && active >= limit) {
          await new Promise<void>(resolve => { waiters.push(resolve) })
        }
        active++
      })()
    },
    release() {
      active--
      waiters.shift()?.()
    },
    abort() {
      aborted = true
      for (const wake of waiters.splice(0)) wake()
    },
  }
}

export async function copyFileChunks(options: {
  source: FileEndpoint; destination: FileEndpoint; file: FileEntry; transferId: string; path: string
  limiter?: ChunkLimiter; check(): void; progress(bytes: number): void
}): Promise<void> {
  const { source, destination, file, transferId, path } = options
  const localLimiter = options.limiter ? undefined : createChunkLimiter()
  const limiter = options.limiter ?? localLimiter!
  const active = new Set<Promise<void>>()
  let submitting = Promise.resolve()
  let failure: { error: unknown } | undefined
  const fail = (error: unknown) => {
    if (!failure) {
      failure = { error }
      localLimiter?.abort()
    }
  }
  const check = () => { options.check(); if (failure) throw failure.error }
  check()
  const { readId } = (await source.call("openRead", { path: file.path, modifiedAt: file.modifiedAt })).value

  function queue(offset: number, length: number): void {
    // Observe read failures immediately, including reads ahead of a slower chunk.
    const reading = (length
      ? source.call("read", { path: file.path, offset, length, modifiedAt: file.modifiedAt, readId })
      : Promise.resolve({ value: { bytes: 0 }, data: new Uint8Array() })
    ).catch(error => { fail(error); return undefined })
    let writing: Promise<FileReply<{ bytes: number }>> | undefined
    const submitted = submitting.then(async () => {
      const chunk = await reading
      check()
      if (!chunk?.data || chunk.data.byteLength !== length || chunk.value.bytes !== length) throw new Error(`File changed during transfer: ${file.name}`)
      // Submit writes in offset order, but let the next chunk enter the channel
      // before this acknowledgement returns. Receivers serialize disk mutations.
      writing = destination.call("write", { transferId, path, offset }, chunk.data)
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
    catch (error) { if (!failure) throw error }
  }
}

export async function writeBufferChunks(options: {
  destination: FileEndpoint; data: Uint8Array; transferId: string; path?: string; signal?: AbortSignal
  check(): void; progress(bytes: number): void
}): Promise<void> {
  const { destination, data, transferId, path = "", signal } = options
  const active = new Set<Promise<void>>()
  let available: (() => void) | undefined
  let submitting = Promise.resolve()
  let failure: { error: unknown } | undefined
  const fail = (error: unknown) => { failure ??= { error } }
  const check = () => { options.check(); if (failure) throw failure.error }
  const wake = () => { available?.(); available = undefined }
  signal?.addEventListener("abort", wake, { once: true })
  check()

  function queue(offset: number, length: number): void {
    const chunk = data.subarray(offset, offset + length)
    let writing: Promise<FileReply<{ bytes: number }>> | undefined
    const submitted = submitting.then(() => {
      check()
      writing = destination.call("write", { transferId, path, offset }, chunk)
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
    signal?.removeEventListener("abort", wake)
    await Promise.all(active)
  }
}
