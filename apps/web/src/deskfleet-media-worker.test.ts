import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { runInNewContext } from "node:vm"
import { createBrowserFiles } from "@deskfleet/client/browser-files"
import { createBrowserMedia } from "@deskfleet/client/browser-media"
import type { CentralApi, CentralEvent } from "@deskfleet/client/central"
import { FilesRpcClient } from "@deskfleet/client/files-rpc"
import { afterEach, expect, test, vi } from "vitest"

const source = stripTypeScriptTypes(readFileSync(new URL("./deskfleet-media-worker.ts", import.meta.url), "utf8"))
const scope = "https://example.test/app/"
const id = "00000000-0000-4000-8000-000000000001"
const url = `${scope}__deskfleet_media__/${id}`

afterEach(() => vi.unstubAllGlobals())

/** Exercise both sides of the actual worker handshake over native MessagePorts. */
function browser(respond: (id: string, request: Request) => Promise<Response>) {
  const controller = { scriptURL: `${scope}deskfleet-media.js` }
  const workers = Object.assign(new EventTarget(), {
    getRegistration: vi.fn(async () => undefined),
    controller: null as typeof controller | null,
    register: vi.fn(async () => {
      setTimeout(() => {
        workers.controller = controller
        workers.dispatchEvent(new Event("controllerchange"))
      }, 0)
    }),
  })
  vi.stubGlobal("location", new URL(scope))
  vi.stubGlobal("isSecureContext", true)
  vi.stubGlobal("navigator", { serviceWorker: workers })
  const client = {
    postMessage(data: unknown, ports: MessagePort[]) {
      workers.dispatchEvent(Object.assign(new Event("message"), { data, ports, source: controller }))
    },
  }
  const get = vi.fn(async (key: string) => key === "owner" ? client : undefined)
  type FetchListener = (event: { request: Request; clientId: string; respondWith(response: Response | Promise<Response>): void }) => void
  let dispatch!: FetchListener
  runInNewContext(source, {
    URL, Response, MessageChannel, ReadableStream, setTimeout, clearTimeout, clients: { get }, registration: { scope },
    addEventListener(name: string, listener: FetchListener) { if (name === "fetch") dispatch = listener },
  })
  function fetch(request: Request, clientId = "owner", destination = "video") {
    Object.defineProperty(request, "destination", { value: destination })
    let result: Response | Promise<Response> | undefined
    dispatch({ request, clientId, respondWith(response) { result = response } })
    return result
  }
  return { fetch, workers, client, get, api: createBrowserMedia("/app/", respond) }
}

test("a newly controlled page streams just the requested range to its own media element", async () => {
  const respond = vi.fn(async (_id: string, _request: Request) => new Response(new Uint8Array([1, 2]), {
    status: 206, headers: { "Content-Range": "bytes 9-10/11", "Content-Type": "video/mp4" },
  }))
  const { api, fetch, workers, get } = browser(respond)
  await expect(Promise.all([api.mediaUrl(id), api.mediaUrl(id)])).resolves.toEqual([url, url])
  expect(workers.register).toHaveBeenCalledExactlyOnceWith(`${scope}deskfleet-media.js`, { scope })
  const response = await fetch(new Request(url, { headers: { Range: "bytes=9-", Cookie: "ignored" } }))
  expect(get).toHaveBeenCalledExactlyOnceWith("owner")
  expect(respond).toHaveBeenCalledExactlyOnceWith(id, expect.any(Request))
  const [, request] = respond.mock.calls[0]!
  expect([...request.headers]).toEqual([["range", "bytes=9-"]])
  expect(response?.status).toBe(206)
  expect(response?.headers.get("Content-Range")).toBe("bytes 9-10/11")
  expect(await response?.bytes()).toEqual(new Uint8Array([1, 2]))
  api.close()
  await expect(api.mediaUrl(id)).resolves.toBeNull()
})

test.each(["reader", "fetch"])("transferred streams apply backpressure and cancel the page read on %s abort", async source => {
  const cancel = vi.fn()
  const pull = vi.fn((controller: ReadableStreamDefaultController) => controller.enqueue(new Uint8Array([3])))
  const { api, fetch } = browser(async () => new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 })))
  await api.mediaUrl(id)
  const controller = new AbortController()
  const response = await fetch(new Request(url, { signal: controller.signal }), "owner", "audio")
  const reader = response!.body!.getReader()
  expect((await reader.read()).value).toEqual(new Uint8Array([3]))
  await vi.waitFor(() => expect(pull.mock.calls.length).toBeGreaterThan(1))
  if (source === "reader") await reader.cancel()
  else controller.abort()
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
  expect(pull.mock.calls.length).toBeLessThanOrEqual(2)
  api.close()
})

test("abort before response headers reaches the originating page", async () => {
  const requestReceived = Promise.withResolvers<AbortSignal>()
  const { api, fetch } = browser(async (_id, request) => {
    requestReceived.resolve(request.signal)
    return new Promise((_resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })
    })
  })
  await api.mediaUrl(id)
  const controller = new AbortController()
  const response = fetch(new Request(url, { signal: controller.signal }))
  const signal = await requestReceived.promise
  controller.abort()
  expect((await response)?.status).toBe(504)
  await vi.waitFor(() => expect(signal.aborted).toBe(true))
  api.close()
})

test("a seek while the page hands off headers cancels the in-flight response", async () => {
  const controller = new AbortController()
  const aborted = vi.fn()
  const { api, fetch, client } = browser(async (_id, request) => {
    request.signal.addEventListener("abort", aborted)
    return new Response(new Uint8Array([5]))
  })
  await api.mediaUrl(id)
  const post = client.postMessage
  client.postMessage = (data, ports) => {
    post(data, ports)
    controller.abort()
  }
  const response = await fetch(new Request(url, { signal: controller.signal }))
  expect(response?.status).toBe(504)
  await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce())
  api.close()
})

test("a Web account reset revokes old media handles while retaining the worker for new opens", async () => {
  const { fetch, workers } = browser(vi.fn())
  vi.stubGlobal("window", new EventTarget())
  const call = vi.spyOn(FilesRpcClient.prototype, "call").mockImplementation(async method => {
    if (method === "resolve") return { value: { kind: "file", path: "/clips/a.mp4", name: "a.mp4", size: 2 ** 31, modifiedAt: 10 } }
    if (method === "read") return { value: { bytes: 2 }, data: new Uint8Array([8, 9]) }
    throw new Error("Unexpected operation")
  })
  let reset!: (event: CentralEvent) => void
  const central = { onEvent(listener: typeof reset) { reset = listener; return () => {} } } as unknown as CentralApi
  const files = createBrowserFiles(central, undefined, "/app/")
  const request = { sessionId: "session", uri: "a.mp4", target: { kind: "machine", machineId: "machine", teamId: "team" } } as const
  const first = (await files.openMedia!(request))!
  const response = await fetch(new Request(first.url, { headers: { Range: "bytes=-2" } }))
  expect(await response?.bytes()).toEqual(new Uint8Array([8, 9]))
  expect(call.mock.calls[1]?.[1]).toMatchObject({ path: "/clips/a.mp4", offset: 2 ** 31 - 2, length: 2 })
  reset({ type: "accountChanged" })
  expect((await fetch(new Request(first.url)))?.status).toBe(404)
  const second = (await files.openMedia!(request))!
  expect(second.url).not.toBe(first.url)
  expect((await fetch(new Request(second.url, { method: "HEAD" })))?.status).toBe(200)
  await files.releaseMedia!(second.id)
  expect((await fetch(new Request(second.url)))?.status).toBe(404)
  expect(workers.register).toHaveBeenCalledOnce()
  await files.close()
})

test("the worker ignores ordinary URLs and denies scripts, navigations, invalid tokens, and missing clients", async () => {
  const respond = vi.fn()
  const { api, fetch, get } = browser(respond)
  await api.mediaUrl(id)
  expect(fetch(new Request(scope))).toBeUndefined()
  expect(fetch(new Request(url.replace("example.test", "elsewhere.test")))).toBeUndefined()
  for (const destination of ["script", "document", "image", "worker"]) {
    expect((await fetch(new Request(url), "owner", destination))?.status).toBe(404)
  }
  expect((await fetch(new Request(url + "?path=x")))?.status).toBe(404)
  expect((await fetch(new Request(url, { method: "POST" })))?.status).toBe(404)
  expect((await fetch(new Request(url), ""))?.status).toBe(404)
  expect(get).not.toHaveBeenCalled()
  expect((await fetch(new Request(url), "another-tab"))?.status).toBe(404)
  expect(get).toHaveBeenCalledExactlyOnceWith("another-tab")
  expect(respond).not.toHaveBeenCalled()
  api.close()
})

test("a blocked worker or another app's controller falls back without replacing it", async () => {
  const blocked = browser(vi.fn())
  blocked.workers.register.mockRejectedValueOnce(new Error("permission denied"))
  await expect(blocked.api.mediaUrl(id)).resolves.toBeNull()
  await expect(blocked.api.mediaUrl(id)).resolves.toBe(url)
  blocked.api.close()
  const other = browser(vi.fn())
  other.workers.controller = { scriptURL: `${scope}other.js` }
  await expect(other.api.mediaUrl(id)).resolves.toBeNull()
  expect(other.workers.register).not.toHaveBeenCalled()
  const insecure = browser(vi.fn())
  vi.stubGlobal("isSecureContext", false)
  await expect(insecure.api.mediaUrl(id)).resolves.toBeNull()
  expect(insecure.workers.register).not.toHaveBeenCalled()
})
