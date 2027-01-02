import { FILE_CHUNK_BYTES, type FileEndpoint, type FileEntry } from "@deskfleet/protocol/files"
import type { ChunkLimiter } from "./file-pipeline.ts"

// At most 508 KiB per response, even for an open-ended "bytes=0-" request.
const READ_AHEAD_CHUNKS = 4
const PROBE_BYTES = 64 * 1024

interface ByteRange { start: number; end: number } // exclusive end

/** Native players issue single ranges, including suffix and open-ended ranges. */
function parseRange(header: string, size: number): ByteRange | undefined {
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header)
  if (!match || !size) return
  const [, first, last] = match
  if (!first) {
    const length = Number(last)
    if (length > 0) return { start: Math.max(0, size - length), end: size }
    return
  }
  const start = Number(first)
  const end = last ? Math.min(size, Number(last) + 1) : size
  if (start < end) return { start, end }
}

export interface FileMediaSource {
  file: FileEntry
  endpoint: FileEndpoint
  mimeType: string
  lifetime: AbortController
}

async function readRange(source: FileMediaSource, offset: number, length: number, limiter: ChunkLimiter, signal: AbortSignal) {
  const waiting = limiter.acquire()
  if (waiting) await waiting
  try {
    signal.throwIfAborted()
    const { path, modifiedAt } = source.file
    // A read without readId opens, validates and closes its own handle on the
    // daemon. Playback can pause indefinitely without pinning an idle handle.
    const chunk = await source.endpoint.call("read", { path, modifiedAt, offset, length }, undefined, { signal })
    if (chunk.value.bytes !== length || chunk.data?.byteLength !== length) {
      throw new Error("File changed while loading the preview")
    }
    return chunk.data
  } finally {
    limiter.release()
  }
}

function streamRange(source: FileMediaSource, range: ByteRange, limiter: ChunkLimiter, request: AbortSignal, probe: boolean) {
  const stop = new AbortController()
  const lifetime = source.lifetime.signal
  let next = range.start
  let delivered = 0
  let stream: ReadableStreamDefaultController<Uint8Array>
  const pending: Array<Promise<Uint8Array | undefined>> = []

  function finish() {
    pending.length = 0
    request.removeEventListener("abort", abort)
    lifetime.removeEventListener("abort", abort)
  }
  function fail(reason: unknown) {
    stream.error(reason)
    stop.abort(reason)
    finish()
  }
  function abort() {
    fail(lifetime.reason ?? request.reason)
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller
      request.addEventListener("abort", abort, { once: true })
      lifetime.addEventListener("abort", abort, { once: true })
      if (request.aborted || lifetime.aborted) abort()
    },
    async pull(controller) {
      // Players often start an open-ended range, consume only the header,
      // then jump to the index. Ramp up only when the player keeps pulling.
      const probing = probe && delivered < 2
      const readAhead = probing ? 1 : READ_AHEAD_CHUNKS
      while (pending.length < readAhead && next < range.end) {
        const length = Math.min(probing ? PROBE_BYTES : FILE_CHUNK_BYTES, range.end - next)
        // Handle failures immediately even if an earlier read is still pending.
        pending.push(readRange(source, next, length, limiter, stop.signal).catch(error => {
          fail(error)
          return undefined
        }))
        next += length
      }
      const bytes = await pending.shift()
      if (!bytes || stop.signal.aborted) return
      controller.enqueue(bytes)
      delivered++
      if (!pending.length && next === range.end) {
        controller.close()
        finish()
      }
    },
    cancel(reason) {
      stop.abort(reason)
      finish()
    },
  }, { highWaterMark: 0 })
}

/** Both host adapters supply the original Range header and request lifetime. */
export function mediaResponse(source: FileMediaSource, request: Request, limiter: ChunkLimiter): Response {
  const { size } = source.file
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "Content-Type": source.mimeType,
    "X-Content-Type-Options": "nosniff",
  })
  if (request.method !== "GET" && request.method !== "HEAD") {
    headers.set("Allow", "GET, HEAD")
    return new Response(null, { status: 405, headers })
  }
  const header = request.method === "GET" ? request.headers.get("Range") : null
  const range = header === null ? { start: 0, end: size } : parseRange(header, size)
  if (!range) {
    headers.set("Content-Range", `bytes */${size}`)
    return new Response(null, { status: 416, headers })
  }
  const { start, end } = range
  if (header !== null) headers.set("Content-Range", `bytes ${start}-${end - 1}/${size}`)
  headers.set("Content-Length", String(end - start))
  const probe = Boolean(header?.endsWith("-") && end - start > READ_AHEAD_CHUNKS * FILE_CHUNK_BYTES)
  const body = request.method === "HEAD" || !size ? null : streamRange(source, range, limiter, request.signal, probe)
  return new Response(body, { status: header === null ? 200 : 206, headers })
}
