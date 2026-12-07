import { createContext } from "@moeru/eventa"
import { expect, test, vi } from "vitest"
import type { CentralApi } from "@deskfleet/client/central"
import type { MainIpcContext } from "./ipc.ts"
import { createDesktopRendererClient } from "../renderer/src/desktop-api.ts"

vi.mock("electron", () => ({ ipcMain: {} }))
vi.mock("./ports-peer.ts", () => ({ openNativePortForward: vi.fn() }))
import { installPorts, validatePortForwardRequest } from "./ports.ts"

const target = { teamId: "team", machineId: "machine" }
const bridge = { platform: "linux" as const, locale: "en-US" as const, includeCentral: false, send() {}, on: () => () => {} }

test("port forwarding validates loopback targets and applies ephemeral local port defaults", () => {
  expect(validatePortForwardRequest({ target, targetPort: 3000 })).toEqual({ target, localPort: 0, targetHost: "127.0.0.1", targetPort: 3000 })
  expect(validatePortForwardRequest({ target, targetHost: "::1", localPort: 41000, targetPort: 9229 })).toEqual({ target, localPort: 41000, targetHost: "::1", targetPort: 9229 })
  expect(validatePortForwardRequest({ target, targetHost: "localhost", targetPort: 5173 })).toEqual({ target, localPort: 0, targetHost: "localhost", targetPort: 5173 })
  for (const value of ["localhost.example", "0.0.0.0", "192.168.0.1", "127.1", "[::1]", null]) {
    expect(() => validatePortForwardRequest({ target, targetPort: 3000, targetHost: value })).toThrow("loopback")
  }
  expect(() => validatePortForwardRequest({ target, targetPort: 3000, localHost: "0.0.0.0" })).toThrow("always binds")
  for (const value of [-1, 65536, 1.5, "3000", null, NaN]) {
    expect(() => validatePortForwardRequest({ target, targetPort: value })).toThrow("TCP port")
    expect(() => validatePortForwardRequest({ target, targetPort: 3000, localPort: value })).toThrow("TCP port")
  }
  expect(() => validatePortForwardRequest({ target, targetPort: 0 })).toThrow("TCP port")
  expect(() => validatePortForwardRequest({ target: { teamId: "", machineId: "machine" }, targetPort: 3000 })).toThrow("identifier")
  expect(() => validatePortForwardRequest({ target: { teamId: "team", machineId: "machine\0" }, targetPort: 3000 })).toThrow("identifier")
  expect(() => validatePortForwardRequest(null)).toThrow("Invalid")
})

test("ports IPC serves forwarding operations and unregisters on close", async () => {
  const ctx = createContext() as unknown as MainIpcContext
  const central = { onEvent: vi.fn(() => vi.fn()) } as unknown as CentralApi
  const installed = installPorts(central, ctx)
  const { api } = createDesktopRendererClient(bridge, () => {}, { main: ctx, window: ctx })
  await expect(api.ports!.list()).resolves.toEqual([])
  await expect(api.ports!.stop("")).rejects.toThrow("identifier")
  await expect(api.ports!.start({ target, targetPort: 3000, targetHost: "0.0.0.0" as never })).rejects.toThrow("loopback")
  await installed.close()
})
