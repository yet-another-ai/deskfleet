import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createContext } from "@moeru/eventa"
import { createClientContainer } from "@deskfleet/client/core/container"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { portsEventaClientPlugin } from "@deskfleet/client/plugins/index"
import { portsApiKey } from "@deskfleet/client/sdk/ports"
import { peek } from "injeca"
import { expect, test, vi } from "vitest"
import { createDesktopAccountContainer, createDesktopCoreContainer } from "../../core/containers.ts"
import type { MainIpcContext } from "../../core/ipc.ts"
import type { BackgroundLifecycle } from "../../core/lifecycle.ts"

vi.mock("electron", () => ({
  app: { isPackaged: false, getVersion: () => "0.33.0", getPreferredSystemLanguages: () => ["en-US"] },
  BrowserWindow: {}, desktopCapturer: {}, dialog: {}, globalShortcut: { register: vi.fn(), unregister: vi.fn() }, ipcMain: {}, Menu: {}, MenuItem: {},
  nativeImage: {}, nativeTheme: { themeSource: "system" }, net: {}, Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() }, powerSaveBlocker: { start: () => 1, stop: () => {} },
  protocol: {}, safeStorage: {}, session: { defaultSession: {
    protocol: { handle: vi.fn(), unhandle: vi.fn() }, webRequest: { onBeforeSendHeaders: vi.fn() },
  } }, shell: {}, Tray: {}, WebContentsView: {},
}))
vi.mock("@deskfleet/daemon/ports-peer", () => ({ openNativePortForward: vi.fn() }))
import { portsDesktopMainPlugin, validatePortForwardRequest } from "./plugin.ts"

const target = { teamId: "team", machineId: "machine" }

const stubLifecycle: BackgroundLifecycle = {
  quitting: false,
  quit() {},
  restart() {},
  setInstallingUpdate() {},
}

test("port forwarding validates loopback targets and applies ephemeral local port defaults", () => {
  expect(validatePortForwardRequest({ target, targetPort: 3000 })).toEqual({
    target,
    localPort: 0,
    targetHost: "127.0.0.1",
    targetPort: 3000,
  })
  expect(validatePortForwardRequest({ target, targetHost: "::1", localPort: 41000, targetPort: 9229 })).toEqual({
    target,
    localPort: 41000,
    targetHost: "::1",
    targetPort: 9229,
  })
  expect(validatePortForwardRequest({ target, targetHost: "localhost", targetPort: 5173 })).toEqual({
    target,
    localPort: 0,
    targetHost: "localhost",
    targetPort: 5173,
  })
  for (const value of ["localhost.example", "0.0.0.0", "192.168.0.1", "192.168.1.1", "127.1", "[::1]", null]) {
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

test("ports desktop main plugin and client Eventa plugin serve forwarding operations and unregister on stop", async () => {
  const userData = await mkdtemp(join(tmpdir(), "deskfleet-ports-plugin-"))
  try {
    const ctx = createContext() as unknown as MainIpcContext
    const core = createDesktopCoreContainer({
      lifecycle: stubLifecycle,
      mainIpc: ctx,
      userData,
      platform: "linux",
      auvPath: "/tmp/auv",
    })
    await core.start()

    const account = createDesktopAccountContainer({
      core, userData, platform: "linux", plugins: [portsDesktopMainPlugin],
    })
    await account.units.central.replace(() => ({
      status: async () => ({ serverUrl: "https://fleet.example", siteAdmin: false }),
      onEvent: vi.fn(() => vi.fn()),
      dispose: vi.fn(),
    }) as unknown as HttpCentralClient)
    await account.start()

    const clientHandle = createClientContainer({
      api: { platform: "linux", locale: "en-US" } as unknown as DeskfleetDesktopApi,
      eventaContext: ctx,
      plugins: [portsEventaClientPlugin],
    })
    await clientHandle.start()

    const resolved = peek(clientHandle.container, portsApiKey)
    expect(resolved.kind).toBe("resolved")
    if (resolved.kind !== "resolved") throw new Error("Expected portsApiKey to resolve")

    const ports = resolved.value
    await expect(ports.list()).resolves.toEqual([])
    await expect(ports.stop("")).rejects.toThrow("identifier")
    await expect(ports.start({ target, targetPort: 3000, targetHost: "0.0.0.0" as never })).rejects.toThrow("loopback")

    await clientHandle.dispose()
    await core.stop()
    await core.dispose()
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})
