// Classic, self-contained worker. Its scope is the app base so it can control the
// player document, but only virtual media requests use respondWith().
interface MediaWorkerScope {
  registration: { scope: string }
  skipWaiting(): Promise<void>
  clients: {
    claim(): Promise<void>
    get(id: string): Promise<{ postMessage(message: unknown, transfer: Transferable[]): void } | undefined>
  }
  addEventListener(type: "install" | "activate", handler: (event: { waitUntil(work: Promise<void>): void }) => void): void
  addEventListener(type: "fetch", handler: (event: {
    request: Request
    clientId: string
    respondWith(response: Response | Promise<Response>): void
  }) => void): void
}

const mediaWorker = globalThis as unknown as MediaWorkerScope
const mediaPrefix = new URL("__deskfleet_media__/", mediaWorker.registration.scope).href
mediaWorker.addEventListener("install", event => event.waitUntil(mediaWorker.skipWaiting()))
mediaWorker.addEventListener("activate", event => event.waitUntil(mediaWorker.clients.claim()))
mediaWorker.addEventListener("fetch", event => {
  const { request, clientId } = event
  if (!request.url.startsWith(mediaPrefix)) return
  const id = request.url.slice(mediaPrefix.length)
  if (!clientId || !/^[0-9a-f-]{36}$/u.test(id)
    || (request.method !== "GET" && request.method !== "HEAD")
    || (request.destination !== "audio" && request.destination !== "video" && request.destination !== "")) {
    event.respondWith(new Response(null, { status: 404 }))
    return
  }
  event.respondWith(mediaResponse(clientId, id, request))
})

async function mediaResponse(clientId: string, id: string, request: Request): Promise<Response> {
  // Never broadcast a token across tabs. Each document has its own live file manager.
  const client = await mediaWorker.clients.get(clientId)
  if (!client || request.signal.aborted) return new Response(null, { status: 404 })
  const { port1, port2 } = new MessageChannel()
  return new Promise<Response>(resolve => {
    // The handshake port is needed only until the response stream arrives.
    const finish = (response: Response, result: "accepted" | "cancel") => {
      clearTimeout(timer)
      request.signal.removeEventListener("abort", cancel)
      port1.postMessage(result)
      port1.close()
      resolve(response)
    }
    const cancel = () => finish(new Response(null, { status: 504 }), "cancel")
    // Bound the handshake when the owning page navigates away or stops responding.
    const timer = setTimeout(cancel, 15_000)
    request.signal.addEventListener("abort", cancel, { once: true })
    port1.onmessageerror = cancel
    port1.onmessage = ({ data }) => {
      try {
        const body = data.body ? mediaBody(data.body, request.signal) : null
        finish(new Response(body, { status: data.status, headers: data.headers }), "accepted")
      } catch { cancel() }
    }
    try {
      client.postMessage({
        type: "deskfleet:media", id, method: request.method,
        range: request.headers.get("Range"),
      }, [port2])
    } catch { cancel() }
  })
}

// Native players can abort the fetch on a seek before cancelling the response
// reader. Cancel the transferred stream even when playback has stopped pulling.
function mediaBody(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader()
  const stop = () => signal.removeEventListener("abort", abort)
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}) }
  signal.addEventListener("abort", abort, { once: true })
  void reader.closed.then(stop, stop)
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) controller.close()
      else controller.enqueue(value)
    },
    cancel(reason) { return reader.cancel(reason) },
  }, { highWaterMark: 0 })
}
