import { afterEach, expect, test, vi } from "vitest"
import type { ActiveDesktopController, DaemonEvent } from "@deskfleet/protocol/control"
import type { DesktopPermissionsState } from "@deskfleet/client/local-agent"
import { createLocalAgentRuntime } from "./local-agent-runtime.ts"
import { desktopCentralTransport } from "./central-transport.ts"

const mocks = vi.hoisted(() => ({ connect: vi.fn(), startDaemon: vi.fn() }))
vi.mock("@deskfleet/daemon/control-client", () => ({ DaemonClient: { connect: mocks.connect } }))
vi.mock("@deskfleet/daemon", () => ({ startDaemon: mocks.startDaemon }))
vi.mock("electron", () => ({ net: { fetch: vi.fn(), WebSocket: vi.fn() } }))
afterEach(() => vi.clearAllMocks())

test("connection retains permission outcomes received alongside its initial handshake", async () => {
  let event!: (event: DaemonEvent) => void
  const client = {
    closed: false,
    info: { name: "machine", desktop: true, fullDiskAccessPermission: { status: "requesting" }, screenCapturePermission: { status: "requesting" }, accessibilityPermission: { status: "requesting" } },
    call: vi.fn(),
    close: vi.fn(),
  }
  mocks.connect.mockImplementation(async onEvent => {
    event = onEvent
    event({ kind: "desktopPermissionsChanged", permissions: { fullDiskAccessPermission: { status: "denied" }, screenCapturePermission: { status: "granted" }, accessibilityPermission: { status: "requesting" } } })
    return client
  })
  const changed = vi.fn()
  const runtime = createLocalAgentRuntime({ directory: "/daemon", start: vi.fn() })
  const connection = await runtime.connect(vi.fn(), changed)
  expect(connection.desktopPermissions).toEqual({ fullDiskAccessPermission: { status: "denied" }, screenCapturePermission: { status: "granted" }, accessibilityPermission: { status: "requesting" } })
  expect(changed).toHaveBeenCalledExactlyOnceWith(connection.desktopPermissions)
  event({ kind: "localChannelClosed", peerId: "unrelated" })
  expect(changed).toHaveBeenCalledTimes(1)
  event({ kind: "desktopPermissionsChanged", permissions: { fullDiskAccessPermission: { status: "granted" }, screenCapturePermission: { status: "granted" }, accessibilityPermission: { status: "denied" } } })
  expect(changed).toHaveBeenLastCalledWith({ fullDiskAccessPermission: { status: "granted" }, screenCapturePermission: { status: "granted" }, accessibilityPermission: { status: "denied" } })
  expect(connection.desktopPermissions).toEqual({ fullDiskAccessPermission: { status: "granted" }, screenCapturePermission: { status: "granted" }, accessibilityPermission: { status: "denied" } })
})

test("connecting to an existing daemon reads permissions without starting another request", async () => {
  const client = {
    closed: false,
    info: { name: "machine", desktop: true, fullDiskAccessPermission: { status: "denied" }, screenCapturePermission: { status: "denied" }, accessibilityPermission: { status: "granted" } },
    call: vi.fn(),
    close: vi.fn(),
  }
  mocks.connect.mockResolvedValue(client)
  const runtime = createLocalAgentRuntime({ directory: "/daemon", start: vi.fn() })
  const connection = await runtime.connect(vi.fn(), vi.fn())
  expect(connection.desktopPermissions).toEqual({ fullDiskAccessPermission: { status: "denied" }, screenCapturePermission: { status: "denied" }, accessibilityPermission: { status: "granted" } })
  expect(client.call).not.toHaveBeenCalled()
})

test("tracks active desktop viewers from the handshake and daemon events and clears them on close", async () => {
  let event!: (event: DaemonEvent) => void
  const client = {
    closed: false,
    info: { name: "machine", desktop: true, activeDesktopViewers: 1, fullDiskAccessPermission: { status: "granted" }, screenCapturePermission: { status: "granted" }, accessibilityPermission: { status: "granted" } },
    call: vi.fn(),
    close: vi.fn(),
  }
  mocks.connect.mockImplementation(async onEvent => { event = onEvent; return client })
  const viewers = vi.fn()
  const connection = await createLocalAgentRuntime({ directory: "/daemon", start: vi.fn() }).connect(vi.fn(), vi.fn(), vi.fn(), viewers)
  expect(connection.activeDesktopViewers).toBe(1)
  event({ kind: "desktopViewersChanged", active: 2 })
  expect(connection.activeDesktopViewers).toBe(2)
  expect(viewers).toHaveBeenCalledExactlyOnceWith(2)
  connection.close()
  expect(connection.activeDesktopViewers).toBe(0)
  expect(viewers).toHaveBeenLastCalledWith(0)
  expect(client.close).toHaveBeenCalledOnce()
})

test("emergency desktop disconnect uses the authenticated daemon connection", async () => {
  const client = { closed: false, info: { name: "machine", desktop: true, activeDesktopViewers: 0, fullDiskAccessPermission: { status: "granted" }, screenCapturePermission: { status: "granted" }, accessibilityPermission: { status: "granted" } }, call: vi.fn(async () => 2), close: vi.fn() }
  mocks.connect.mockResolvedValue(client)
  const connection = await createLocalAgentRuntime({ directory: "/daemon" }).connect(vi.fn(), vi.fn())
  await expect(connection.disconnectDesktop()).resolves.toBe(2)
  expect(client.call).toHaveBeenCalledExactlyOnceWith("desktopDisconnect", {})
})

test("permission actions use the authenticated daemon connection", async () => {
  const permissions = { fullDiskAccessPermission: { status: "granted" }, screenCapturePermission: { status: "denied" }, accessibilityPermission: { status: "granted" } }
  const client = { closed: false, info: permissions, call: vi.fn(async () => permissions), close: vi.fn() }
  mocks.connect.mockResolvedValue(client)
  const runtime = createLocalAgentRuntime({ directory: "/daemon" })
  const connection = await runtime.connect(vi.fn(), vi.fn())
  expect(await connection.refreshPermissions()).toEqual(permissions)
  expect(client.call).toHaveBeenLastCalledWith("permissionsRefresh", {})
  expect(await connection.requestPermission("fullDiskAccess")).toEqual(permissions)
  expect(client.call).toHaveBeenLastCalledWith("permissionRequest", { permission: "fullDiskAccess" })
  expect(connection.desktopPermissions).toEqual(permissions)
})

test.each(["refresh", "request"])("%s responses retain permission events that arrive before the response", async action => {
  const requesting: DesktopPermissionsState = { fullDiskAccessPermission: { status: "requesting" }, screenCapturePermission: { status: "denied" }, accessibilityPermission: { status: "granted" } }
  const granted: DesktopPermissionsState = { ...requesting, fullDiskAccessPermission: { status: "granted" } }
  let event!: (event: DaemonEvent) => void
  let respond!: (permissions: DesktopPermissionsState) => void
  const client = { closed: false, info: requesting, call: vi.fn(() => new Promise<DesktopPermissionsState>(resolve => { respond = resolve })), close: vi.fn() }
  mocks.connect.mockImplementation(async onEvent => { event = onEvent; return client })
  const changed = vi.fn()
  const connection = await createLocalAgentRuntime({ directory: "/daemon" }).connect(vi.fn(), changed)
  const response = action === "refresh" ? connection.refreshPermissions() : connection.requestPermission("fullDiskAccess")
  event({ kind: "desktopPermissionsChanged", permissions: granted })
  respond(requesting)
  expect(await response).toEqual(granted)
  expect(connection.desktopPermissions).toEqual(granted)
  expect(changed).toHaveBeenCalledExactlyOnceWith(granted)
})

function hosted() {
  let resolve!: () => void
  const closed = new Promise<void>(done => { resolve = done })
  return { closed, close: vi.fn(async () => { resolve(); await closed }), resolve }
}

test("desktop startup supplies proxy-aware backend networking and guided permissions to the daemon", async () => {
  const daemon = hosted()
  mocks.startDaemon.mockResolvedValueOnce(daemon)
  const runtime = createLocalAgentRuntime({ directory: "/daemon" })
  await runtime.start()
  expect(mocks.startDaemon).toHaveBeenCalledExactlyOnceWith(0, { controlDirectory: "/daemon", permissionMode: "guided", centralTransport: desktopCentralTransport })
  await runtime.close()
})

test("the app hosts the daemon in-process and closes it when quitting", async () => {
  const daemon = hosted()
  const start = vi.fn(async () => daemon)
  const runtime = createLocalAgentRuntime({ directory: "/daemon", start })
  await runtime.start()
  expect(start).toHaveBeenCalledExactlyOnceWith("/daemon")
  await runtime.close()
  expect(daemon.close).toHaveBeenCalledOnce()
  await runtime.close()
  expect(daemon.close).toHaveBeenCalledOnce()
})

test("a remote shutdown of the hosted daemon is awaited and lets it start again", async () => {
  const first = hosted()
  const second = hosted()
  const start = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const runtime = createLocalAgentRuntime({ directory: "/daemon", start })
  await runtime.start()
  const waiting = runtime.waitForShutdown()
  first.resolve()
  await waiting
  await runtime.start()
  await runtime.close()
  expect(first.close).not.toHaveBeenCalled()
  expect(second.close).toHaveBeenCalledOnce()
})


test("hello carries the daemon-selected X11 backend before any permission event", async () => {
  const client = { closed: false, info: { name: "machine", desktop: true, linuxDesktopBackend: "x11",
    fullDiskAccessPermission: { status: "not-required" }, screenCapturePermission: { status: "not-required" }, accessibilityPermission: { status: "not-required" },
  }, call: vi.fn(), close: vi.fn() }
  mocks.connect.mockResolvedValue(client)
  const runtime = createLocalAgentRuntime({ directory: "/daemon" })
  const connection = await runtime.connect(vi.fn(), vi.fn())
  expect(connection.desktopPermissions.linuxDesktopBackend).toBe("x11")
})

test("desktop controllers start from hello and follow daemon change events", async () => {
  const initial: ActiveDesktopController[] = [{ peerId: "peer-1", teamId: "team", userId: "u1", deviceId: "d1", expiresAt: "2026-12-17T00:00:00.000Z" }]
  const next: ActiveDesktopController[] = [{ ...initial[0]!, peerId: "peer-2", userId: "u2" }]
  let event!: (event: DaemonEvent) => void
  const client = {
    closed: false,
    info: { name: "machine", desktop: true, fullDiskAccessPermission: { status: "not-required" }, screenCapturePermission: { status: "not-required" }, accessibilityPermission: { status: "not-required" }, desktopControllers: initial },
    call: vi.fn(),
    close: vi.fn(),
  }
  mocks.connect.mockImplementation(async onEvent => { event = onEvent; return client })
  const changed = vi.fn()
  const runtime = createLocalAgentRuntime({ directory: "/daemon" })
  const connection = await runtime.connect(vi.fn(), vi.fn(), changed)
  expect(connection.desktopControllers).toEqual(initial)
  event({ kind: "desktopControllersChanged", controllers: next })
  expect(changed).toHaveBeenCalledExactlyOnceWith(next)
  expect(connection.desktopControllers).toEqual(next)
})

test("external shutdown invokes onExternalShutdown while internal connection.shutdown() does not", async () => {
  const callbacks: Array<((params: { autoContinue?: boolean; continuePrompt?: string }) => void) | undefined> = []
  const first = hosted()
  const second = hosted()
  const start = vi.fn(async (_directory: string, onShutdownRequested?: (params: { autoContinue?: boolean; continuePrompt?: string }) => void) => {
    callbacks.push(onShutdownRequested)
    return callbacks.length === 1 ? first : second
  })
  const client = {
    closed: false,
    info: { name: "machine", desktop: true, activeDesktopViewers: 0, fullDiskAccessPermission: { status: "not-required" }, screenCapturePermission: { status: "not-required" }, accessibilityPermission: { status: "not-required" } },
    call: vi.fn().mockRejectedValueOnce(new Error("transient")).mockResolvedValue(null),
    close: vi.fn(),
  }
  mocks.connect.mockResolvedValue(client)
  const onExternalShutdown = vi.fn()

  const runtime = createLocalAgentRuntime({ directory: "/daemon", start, onExternalShutdown })
  await runtime.start()
  const connection = await runtime.connect(vi.fn(), vi.fn())

  // Failed internal shutdown does not suppress future callbacks; successful one does even if callback fires after resolve.
  await expect(connection.shutdown()).rejects.toThrow("transient")
  await connection.shutdown()
  callbacks[0]?.({})
  expect(onExternalShutdown).not.toHaveBeenCalled()
  first.resolve()
  await runtime.waitForShutdown()

  // A subsequent external shutdown on the restarted daemon triggers onExternalShutdown.
  await runtime.start()
  callbacks[1]?.({ autoContinue: true, continuePrompt: "Resume after upgrade" })
  expect(onExternalShutdown).toHaveBeenCalledExactlyOnceWith({ autoContinue: true, continuePrompt: "Resume after upgrade" })
  second.resolve()
  await runtime.close()
})
