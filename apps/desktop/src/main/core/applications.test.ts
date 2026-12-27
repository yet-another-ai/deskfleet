import { beforeEach, expect, test, vi } from "vitest"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { createTestMainContainer } from "../test/container.ts"
import { localAgentCoreKey } from "./keys.ts"

vi.mock("electron", () => ({ ipcMain: {} }))
vi.mock("@deskfleet/native", () => ({ scanLocalApplications: vi.fn(async () => []), openLocalApplication: vi.fn() }))
vi.mock("./daemon-client.ts", () => ({ DaemonClient: { connect: vi.fn() } }))
import { openLocalApplication, scanLocalApplications } from "@deskfleet/native"
import { provideLocalApplications } from "./applications.ts"
import { DaemonClient } from "./daemon-client.ts"

const bridge = { platform: "linux" as const, locale: "en-US" as const, includeCentral: false, send() {}, on: () => () => {} }
const snapshot = {
  teamId: "1", machineId: "1", machineName: "My computer", sessions: [], sessionIds: [] as string[],
  workspaces: [{ id: "12", name: "Project", worktrees: [
    { id: "13", workspaceId: "12", directories: [{ path: "/code/project" }] },
  ] }],
}

beforeEach(() => vi.clearAllMocks())

test("local applications IPC delegates scan and validates openWorkspace requests", async () => {
  const localAgent = { registrations: undefined }
  const { container, ctx, resolve } = createTestMainContainer({
    provide: [[centralApiSdkKey, { status: vi.fn(async () => ({ serverUrl: "https://fleet.example", siteAdmin: false })) }], [localAgentCoreKey, localAgent]],
  })
  await resolve({ ipc: provideLocalApplications(container) })
  const { api } = createDesktopRendererClient(bridge, () => {}, { main: ctx })
  await expect(api.applications!.scan()).resolves.toEqual([])
  expect(scanLocalApplications).toHaveBeenCalledOnce()
  await expect(api.applications!.openWorkspace(null as never)).rejects.toThrow()
  expect(openLocalApplication).not.toHaveBeenCalled()
})

test("accountless Open With prefers the hosted daemon catalog", async () => {
  const listCatalog = vi.fn(async () => snapshot)
  const localAgent = { registrations: { listCatalog, runningSessions: async () => [], interruptRunningSessions: async () => {} } }
  const { container, ctx, resolve } = createTestMainContainer({
    provide: [[centralApiSdkKey, { status: vi.fn(async () => ({ serverUrl: "https://fleet.example", siteAdmin: false })) }], [localAgentCoreKey, localAgent]],
  })
  await resolve({ ipc: provideLocalApplications(container) })
  const { api } = createDesktopRendererClient(bridge, () => {}, { main: ctx })
  await api.applications!.openWorkspace({ applicationId: "vscode", machineId: "local-daemon", workspaceId: "12" })
  expect(listCatalog).toHaveBeenCalledOnce()
  expect(DaemonClient.connect).not.toHaveBeenCalled()
  expect(openLocalApplication).toHaveBeenCalledExactlyOnceWith("vscode", "/code/project")
})

test("accountless Open With falls back to control catalogList when the daemon is only attached", async () => {
  const call = vi.fn(async (method: string) => {
    if (method === "catalogList") return snapshot
    throw new Error(`unexpected ${method}`)
  })
  const close = vi.fn()
  vi.mocked(DaemonClient.connect).mockResolvedValue({ call, close } as unknown as Awaited<ReturnType<typeof DaemonClient.connect>>)
  const localAgent = { registrations: undefined }
  const { container, ctx, resolve } = createTestMainContainer({
    provide: [[centralApiSdkKey, { status: vi.fn(async () => ({ serverUrl: "https://fleet.example", siteAdmin: false })) }], [localAgentCoreKey, localAgent]],
  })
  await resolve({ ipc: provideLocalApplications(container) })
  const { api } = createDesktopRendererClient(bridge, () => {}, { main: ctx })
  await api.applications!.openWorkspace({ applicationId: "vscode", machineId: "local-daemon", workspaceId: "12" })
  expect(call).toHaveBeenCalledExactlyOnceWith("catalogList", {})
  expect(close).toHaveBeenCalledOnce()
  expect(openLocalApplication).toHaveBeenCalledExactlyOnceWith("vscode", "/code/project")
})
