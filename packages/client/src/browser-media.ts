type Respond = (id: string, request: Request) => Promise<Response>

/** A Service Worker can only intercept subresources once it controls this document. */
async function controlPage(workers: ServiceWorkerContainer, script: URL, scope: URL): Promise<boolean> {
  const controlled = () => workers.controller?.scriptURL === script.href
  if (workers.controller && !controlled()) return false
  // The app might share a host with another PWA. Never replace its registration.
  const existing = await workers.getRegistration(scope.href)
  if ([existing?.active, existing?.installing, existing?.waiting].some(worker => worker && worker.scriptURL !== script.href)) return false
  await workers.register(script.href, { scope: scope.href })
  if (controlled()) return true
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      workers.removeEventListener("controllerchange", finish)
      resolve(controlled())
    }
    const timer = setTimeout(finish, 5000)
    workers.addEventListener("controllerchange", finish)
  })
}

/** The page retains the authorized endpoint. The worker receives no filesystem paths or credentials. */
export function createBrowserMedia(base: string, respond: Respond) {
  const scope = new URL(base, location.href)
  const script = new URL("deskfleet-media.js", scope)
  const prefix = new URL("__deskfleet_media__/", scope).href
  let workers: ServiceWorkerContainer | undefined
  let ready: Promise<boolean> | undefined
  let closed = false

  const message = (event: MessageEvent) => {
    const port = event.ports[0]
    const data = event.data
    if (!port || !workers?.controller || event.source !== workers.controller || workers.controller.scriptURL !== script.href
      || data?.type !== "deskfleet:media" || typeof data.id !== "string" || !/^[0-9a-f-]{36}$/u.test(data.id)
      || (data.method !== "GET" && data.method !== "HEAD")) return
    const controller = new AbortController()
    // A seek can beat delivery of the postMessage below. Wait for the worker
    // to accept the stream before dropping our only route for that abort.
    const finish = (accepted: boolean) => {
      clearTimeout(timer)
      port.close()
      if (!accepted) controller.abort()
    }
    const timer = setTimeout(() => finish(false), 20_000)
    port.onmessage = event => finish(event.data === "accepted")
    port.onmessageerror = () => finish(false)
    const headers = new Headers()
    if (data.range) headers.set("Range", data.range)
    const request = new Request(prefix + data.id, { method: data.method, headers, signal: controller.signal })
    void respond(data.id, request).then(response => {
      const body = response.body
      if (controller.signal.aborted) return body?.cancel()
      // Transfer the native stream so backpressure and cancellation propagate across the port.
      port.postMessage({ status: response.status, headers: [...response.headers], body }, body ? [body] : [])
    }).catch(() => {
      controller.abort()
      port.postMessage({ status: 502 })
    })
  }

  const connect = async () => {
    // Older WebViews can expose serviceWorker but fail to transfer a ReadableStream.
    const probe = new ReadableStream({ start: controller => controller.close() })
    structuredClone(probe, { transfer: [probe] })
    const container = navigator.serviceWorker
    if (!container || !await controlPage(container, script, scope) || closed) return false
    workers = container
    workers.addEventListener("message", message)
    return true
  }

  return {
    async mediaUrl(id: string) {
      if (closed || !globalThis.isSecureContext || scope.origin !== location.origin) return null
      const pending = ready ??= connect().catch(() => false)
      if (!await pending || closed || workers?.controller?.scriptURL !== script.href) {
        // A slow activation or a temporary registration failure should not
        // disable media for every subsequent preview in this tab.
        if (ready === pending) ready = undefined
        return null
      }
      return prefix + id
    },
    close() {
      closed = true
      workers?.removeEventListener("message", message)
    },
  }
}
