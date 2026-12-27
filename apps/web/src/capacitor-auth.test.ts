import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { HttpCentralClient } from "@deskfleet/client/http-central"
import { capacitorClientOptions } from "./capacitor-auth.ts"

const mocks = vi.hoisted(() => ({
  platform: "ios",
  authenticate: vi.fn<() => Promise<{ url: string }>>(),
  openExternal: vi.fn<() => Promise<void>>(),
  addListener: vi.fn(),
}))

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => mocks.platform },
}))
vi.mock("@capacitor/app", () => ({ App: { addListener: mocks.addListener } }))
vi.mock("@deskfleet/capacitor-bridge", () => ({ DeskFleetBridge: mocks }))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} })
})
afterEach(() => { vi.unstubAllGlobals() })

test.each(["ios", "android", "ohos"])("account security uses the native browser after loading the web URL on %s", async platform => {
  mocks.platform = platform
  const open = vi.fn(() => null)
  vi.stubGlobal("window", { open })
  const serverUrl = "https://api.example"
  const options = capacitorClientOptions(serverUrl)
  const client = new HttpCentralClient({
    account: options.account!,
    persist: options.persist!,
    authorize: options.authorize!,
    openExternal: options.openExternal,
    fetch: async () => Response.json({ webUrl: "https://web.example" }),
  })
  try {
    await client.openAccountSettings()
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith({ url: "https://web.example/auth/account" })
    mocks.openExternal.mockRejectedValueOnce(new Error("Failed to open URL"))
    await expect(client.openAccountSettings()).rejects.toThrow("Failed to open URL")
    expect(open).not.toHaveBeenCalled()
  } finally {
    await client.dispose()
  }
})

test("external pages reject non-web schemes before calling the native bridge", async () => {
  const options = capacitorClientOptions("https://api.example")
  await expect(options.openExternal!("file:///private")).rejects.toThrow("Invalid external URL")
  expect(mocks.openExternal).not.toHaveBeenCalled()
})

function mockClient(attempt: string, loginVerifier: string) {
  const authorizationUrl = vi.fn(async () => ({
    authorizationUrl: `https://deskfleet.yetanother.ai/auth/desktop?attempt=${attempt}`,
    loginVerifier,
  }))
  const exchange = vi.fn(async () => {})
  return { client: { authorizationUrl, exchange } as unknown as HttpCentralClient, authorizationUrl, exchange }
}

test("authorize uses ASWebAuthenticationSession on iOS and rejects canceled or malformed callbacks", async () => {
  mocks.platform = "ios"
  mocks.authenticate
    .mockResolvedValueOnce({ url: "ai.yetanother.deskfleet://auth/callback#loginCode=ios-code" })
    .mockRejectedValueOnce(new Error("Sign-in canceled"))
    .mockResolvedValueOnce({ url: "https://evil.example/callback#loginCode=bad" })
    .mockResolvedValueOnce({ url: "ai.yetanother.deskfleet://auth/callback#other=1" })

  const options = capacitorClientOptions("https://deskfleet.yetanother.ai")
  const { client, authorizationUrl, exchange } = mockClient("ios-1", "verifier-1")

  await options.authorize!(client)
  expect(authorizationUrl).toHaveBeenCalledExactlyOnceWith("ai.yetanother.deskfleet://auth/callback")
  expect(mocks.authenticate).toHaveBeenCalledExactlyOnceWith({
    url: "https://deskfleet.yetanother.ai/auth/desktop?attempt=ios-1",
    callbackScheme: "ai.yetanother.deskfleet",
  })
  expect(exchange).toHaveBeenCalledExactlyOnceWith("ios-code", "verifier-1")
  expect(mocks.addListener).not.toHaveBeenCalled()

  await expect(options.authorize!(client)).rejects.toThrow("Sign-in canceled")
  await expect(options.authorize!(client)).rejects.toThrow("Invalid authentication callback URL")
  await expect(options.authorize!(client)).rejects.toThrow("Missing login code")
  expect(exchange).toHaveBeenCalledTimes(1)
})

test("authorize preserves Android external browser + appUrlOpen flow", async () => {
  mocks.platform = "android"
  let urlListener: ((event: { url: string }) => void) | undefined
  const remove = vi.fn(async () => {})
  mocks.addListener.mockImplementation(async (_event: string, fn: (event: { url: string }) => void) => {
    urlListener = fn
    return { remove }
  })
  mocks.openExternal.mockImplementation(async () => {
    urlListener?.({ url: "ai.yetanother.deskfleet://other#loginCode=ignored" })
    urlListener?.({ url: "ai.yetanother.deskfleet://auth/callback#loginCode=android-code" })
  })

  const options = capacitorClientOptions("https://deskfleet.yetanother.ai")
  const { client, exchange } = mockClient("android-1", "verifier-android")

  await options.authorize!(client)
  expect(mocks.authenticate).not.toHaveBeenCalled()
  expect(exchange).toHaveBeenCalledExactlyOnceWith("android-code", "verifier-android")
  expect(remove).toHaveBeenCalledOnce()
})

test("authorize supports OHOS (HarmonyOS NEXT) external browser + appUrlOpen flow", async () => {
  mocks.platform = "ohos"
  let urlListener: ((event: { url: string }) => void) | undefined
  const remove = vi.fn(async () => {})
  mocks.addListener.mockImplementation(async (_event: string, fn: (event: { url: string }) => void) => {
    urlListener = fn
    return { remove }
  })
  mocks.openExternal.mockImplementation(async () => {
    urlListener?.({ url: "ai.yetanother.deskfleet://auth/callback#loginCode=ohos-code" })
  })

  const options = capacitorClientOptions("https://deskfleet.yetanother.ai")
  const { client, exchange } = mockClient("ohos-1", "verifier-ohos")

  await options.authorize!(client)
  expect(mocks.authenticate).not.toHaveBeenCalled()
  expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith({
    url: "https://deskfleet.yetanother.ai/auth/desktop?attempt=ohos-1",
  })
  expect(exchange).toHaveBeenCalledExactlyOnceWith("ohos-code", "verifier-ohos")
  expect(remove).toHaveBeenCalledOnce()
})

test("subscribeAccount notifies sibling Capacitor windows when saved credentials change", () => {
  const store = new Map<string, string>()
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) },
  })
  const windowTarget = new EventTarget()
  vi.stubGlobal("window", windowTarget)

  const options = capacitorClientOptions("https://deskfleet.yetanother.ai")
  const updates: unknown[] = []
  const unsubscribe = options.subscribeAccount!(account => updates.push(account))

  store.set("deskfleet.capacitor.account", JSON.stringify({
    serverUrl: "https://deskfleet.yetanother.ai",
    token: "shared-token",
    user: { id: "u1", name: "Ada" },
  }))
  windowTarget.dispatchEvent(Object.assign(new Event("storage"), { key: "other.key" }))
  expect(updates).toEqual([])

  windowTarget.dispatchEvent(Object.assign(new Event("storage"), { key: "deskfleet.capacitor.account" }))
  expect(updates).toEqual([{
    serverUrl: "https://deskfleet.yetanother.ai",
    token: "shared-token",
    user: { id: "u1", name: "Ada" },
  }])

  store.delete("deskfleet.capacitor.account")
  windowTarget.dispatchEvent(new Event("focus"))
  expect(updates).toEqual([
    {
      serverUrl: "https://deskfleet.yetanother.ai",
      token: "shared-token",
      user: { id: "u1", name: "Ada" },
    },
    { serverUrl: "https://deskfleet.yetanother.ai" },
  ])

  unsubscribe()
  windowTarget.dispatchEvent(new Event("focus"))
  expect(updates).toHaveLength(2)
})
