import { afterEach, expect, test, vi } from "vitest"
import { browserClient } from "./browser.ts"
import { HttpCentralClient } from "./http-central.ts"
import type { FilesApi } from "./files.ts"

const clients: HttpCentralClient[] = []
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose()
  vi.unstubAllGlobals()
})

const serverUrl = "https://fleet.example"
const user = { id: "user-1", name: "Ada" }

async function setup(saved?: { serverUrl: string; token: string; user: typeof user }) {
  const values = new Map<string, string>()
  if (saved) values.set("deskfleet.account", JSON.stringify(saved))
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
  vi.stubGlobal("sessionStorage", storage)
  vi.stubGlobal("localStorage", storage)
  vi.stubGlobal("location", { origin: "https://app.example", pathname: "/", hash: "" })
  vi.stubGlobal("navigator", { languages: ["en-US"] })
  vi.stubGlobal("window", new EventTarget())
  vi.stubGlobal("WebSocket", class { close() {} })
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ user, siteAdmin: false })))
  vi.stubGlobal("fetch", fetch)
  const api = await browserClient(`${serverUrl}/`)
  const central = api.central as HttpCentralClient
  clients.push(central)
  return { central, fetch, storage }
}

test("a fresh browser account uses the configured backend", async () => {
  const f = await setup()
  expect(await f.central.status()).toEqual({ serverUrl, user, siteAdmin: false })
  expect(f.fetch).toHaveBeenCalledOnce()
  const request = f.fetch.mock.calls[0]![0] as Request
  expect(request).toMatchObject({ url: `${serverUrl}/api/me`, credentials: "include" })
  expect(Object.fromEntries(request.headers)).toEqual({ accept: "application/json" })
  await f.central.site()
  const siteRequest = f.fetch.mock.calls.at(-1)![0] as Request
  expect(siteRequest).toMatchObject({ url: `${serverUrl}/api/site`, credentials: "include" })
  expect(Object.fromEntries(siteRequest.headers)).toEqual({ accept: "application/json" })
  expect(f.storage.getItem("deskfleet.account")).toBeNull()
})

test("browser authentication uses cookies and ignores saved bearer credentials", async () => {
  const f = await setup({ serverUrl, token: "saved-token", user })
  expect(await f.central.status()).toEqual({ serverUrl, user, siteAdmin: false })
  expect(f.fetch).toHaveBeenCalledOnce()
  const request = f.fetch.mock.calls[0]![0] as Request
  expect(request).toMatchObject({ url: `${serverUrl}/api/me`, credentials: "include" })
  expect(Object.fromEntries(request.headers)).toEqual({ accept: "application/json" })
})

test("browser storage cannot override the configured backend or reuse another server's token", async () => {
  const f = await setup({ serverUrl: "https://old.example", token: "old-token", user })
  expect(await f.central.status()).toEqual({ serverUrl, user, siteAdmin: false })
  expect(f.fetch).toHaveBeenCalledOnce()
  const request = f.fetch.mock.calls[0]![0] as Request
  expect(request).toMatchObject({ url: `${serverUrl}/api/me`, credentials: "include" })
  expect(Object.fromEntries(request.headers)).toEqual({ accept: "application/json" })
  await f.central.site()
  const siteRequest = f.fetch.mock.calls.at(-1)![0] as Request
  expect(siteRequest).toMatchObject({ url: `${serverUrl}/api/site`, credentials: "include" })
  expect(Object.fromEntries(siteRequest.headers)).toEqual({ accept: "application/json" })
})

test("native bearer options omit cookies and attach the saved bearer token", async () => {
  await setup()
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ user, siteAdmin: false })))
  vi.stubGlobal("fetch", fetch)
  const api = await browserClient(`${serverUrl}/`, () => {}, {
    mobile: true,
    account: { serverUrl, token: "native-token", user },
    cookieAuth: false,
  })
  expect(api.mobile).toBe(true)
  expect(api.siteAdministration).toBeUndefined()
  const central = api.central as HttpCentralClient
  clients.push(central)
  expect(await central.status()).toEqual({ serverUrl, user, siteAdmin: false })
  expect(fetch).toHaveBeenCalledOnce()
  const request = fetch.mock.calls[0]![0] as Request
  expect(request).toMatchObject({ url: `${serverUrl}/api/me`, credentials: "omit" })
  expect(Object.fromEntries(request.headers)).toEqual({
    accept: "application/json",
    authorization: "Bearer native-token",
  })
})

test("a native files factory replaces browser file creation without adding browser lifecycle listeners", async () => {
  await setup()
  const addListener = vi.spyOn(window, "addEventListener")
  const files = {} as FilesApi
  const createFiles = vi.fn(() => files)
  const api = await browserClient(serverUrl, () => {}, { mobile: true, createFiles })
  clients.push(api.central as HttpCentralClient)

  expect(api.files).toBe(files)
  expect(createFiles).toHaveBeenCalledExactlyOnceWith(api.central)
  expect(addListener).not.toHaveBeenCalledWith("pagehide", expect.any(Function))
})

test("browserClient exposes pickScreenColor only when EyeDropper is available on non-mobile web", async () => {
  await setup()
  const withoutApi = await browserClient(serverUrl)
  clients.push(withoutApi.central as HttpCentralClient)
  expect(withoutApi.application).toBeUndefined()

  const open = vi.fn<(_?: { signal?: AbortSignal }) => Promise<{ sRGBHex?: string }>>()
  class MockEyeDropper {
    open(options?: { signal?: AbortSignal }) {
      return open(options)
    }
  }
  vi.stubGlobal("EyeDropper", MockEyeDropper)

  const desktopWeb = await browserClient(serverUrl)
  clients.push(desktopWeb.central as HttpCentralClient)
  open.mockResolvedValueOnce({ sRGBHex: "#3b82f6" })
  const controller = new AbortController()
  await expect(desktopWeb.application?.pickScreenColor?.(controller.signal)).resolves.toBe("#3B82F6")
  expect(open).toHaveBeenCalledWith({ signal: controller.signal })

  open.mockRejectedValueOnce(new DOMException("Aborted", "AbortError"))
  await expect(desktopWeb.application?.pickScreenColor?.()).resolves.toBeNull()

  const mobileWeb = await browserClient(serverUrl, () => {}, { mobile: true })
  clients.push(mobileWeb.central as HttpCentralClient)
  expect(mobileWeb.application).toBeUndefined()
})
