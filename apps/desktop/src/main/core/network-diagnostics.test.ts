import { createContext, defineInvoke } from "@moeru/eventa"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { NatTestResult } from "@deskfleet/client/network-diagnostics"
import { networkDiagnosticsEvents } from "../../shared/ipc-events.ts"
import type { MainIpcContext } from "./ipc.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

vi.mock("electron", () => ({ ipcMain: {} }))
vi.mock("@deskfleet/native", () => ({ testNat: vi.fn() }))
import { testNat } from "@deskfleet/native"
import { createContainer, provide, start, stop, type Container } from "injeca"
import { httpCentralSystemKey } from "../sdk/system/index.ts"
import { mainIpcCoreKey } from "./keys.ts"
import { invokeNetworkDiagnostics } from "./network-diagnostics.ts"

const bridge = { platform: "linux" as const, locale: "en-US" as const, includeCentral: false, send() {}, on: () => () => {} }
const containers: Container[] = []
beforeEach(() => vi.clearAllMocks())
afterEach(async () => { await Promise.all(containers.splice(0).map(c => stop(c))) })

async function setup(stunUrls = ["stun:owned.example:3478"]) {
  const ctx = createContext() as unknown as MainIpcContext
  const networkConfiguration = vi.fn(async () => ({ stunUrls }))
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => ctx)
  provide(container, httpCentralSystemKey, () => ({ networkConfiguration }) as never)
  invokeNetworkDiagnostics(container)
  await start(container)
  containers.push(container)
  const { api } = createDesktopRendererClient(bridge, () => {}, { main: ctx, window: ctx })
  return { ctx, api: api.networkDiagnostics!, networkConfiguration }
}

test("uses deployment order and never accepts a renderer-supplied STUN server", async () => {
  const { ctx, networkConfiguration } = await setup(["stun:owned.example:3478", "stun:backup.example:3479"])
  await defineInvoke(ctx, networkDiagnosticsEvents.testNat)(["untrusted.example:9999"] as never)
  expect(networkConfiguration).toHaveBeenCalledExactlyOnceWith()
  expect(testNat).toHaveBeenCalledExactlyOnceWith("owned.example:3478")
})

test.each([
  [["stun:owned.example"], "owned.example:3478"],
  [["STUN:192.0.2.1:5349?transport=udp"], "192.0.2.1:5349"],
  [["stuns:secure.example:5349", "stun:[2001:db8::1]:3478", "stun:tcp.example?transport=tcp", "stun:owned.example:3479"], "owned.example:3479"],
] as const)("selects a UDP IPv4-compatible endpoint from %j", async (urls, endpoint) => {
  const { api } = await setup([...urls])
  await api.testNat()
  expect(testNat).toHaveBeenCalledExactlyOnceWith(endpoint)
})

test.each([
  [[]],
  [["stuns:secure.example:5349"]],
  [["stun:[2001:db8::1]:3478"]],
  [["stun:owned.example:0", "stun:owned.example:65536", "turn:relay.example:3478"]],
])("reports missing compatible service configuration without probing %j", async urls => {
  const { api } = await setup(urls)
  await expect(api.testNat()).rejects.toThrow("no IPv4 UDP STUN server configured")
  expect(testNat).not.toHaveBeenCalled()
})

test("does not probe if fetching the service configuration fails", async () => {
  const { api, networkConfiguration } = await setup()
  networkConfiguration.mockRejectedValueOnce(new Error("Service unavailable"))
  await expect(api.testNat()).rejects.toThrow("Service unavailable")
  expect(testNat).not.toHaveBeenCalled()
})

test("returns the local result and refreshes service configuration on retry", async () => {
  const { api, networkConfiguration } = await setup()
  vi.mocked(testNat).mockRejectedValueOnce(new Error("STUN server has no IPv4 address"))
  await expect(api.testNat()).rejects.toThrow("no IPv4 address")
  const result = {
    server: "203.0.113.1:3478", localAddress: "192.168.1.10:50000", publicAddress: "198.51.100.1:52000",
    mapping: "endpoint-independent", filtering: "address-and-port-dependent", status: "complete", durationMs: 4500,
  } satisfies NatTestResult
  networkConfiguration.mockResolvedValueOnce({ stunUrls: ["stun:updated.example:3479"] })
  vi.mocked(testNat).mockResolvedValueOnce(result)
  await expect(api.testNat()).resolves.toEqual(result)
  expect(networkConfiguration).toHaveBeenCalledTimes(2)
  expect(testNat).toHaveBeenLastCalledWith("updated.example:3479")
})
