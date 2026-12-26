import type { WebContents, HandlerDetails } from "electron"
import { beforeEach, expect, test, vi } from "vitest"
import { attachExternalLinks, isAuxiliaryRendererUrl, parseRendererWindowUrl } from "./external-links.ts"

const mocks = vi.hoisted(() => ({ openExternal: vi.fn().mockResolvedValue(undefined) }))
vi.mock("electron", () => ({ shell: mocks }))
beforeEach(() => vi.clearAllMocks())

test("explicit external-window requests open HTTP(S) in the system browser while denying renderer windows", () => {
  const contents = { setWindowOpenHandler: vi.fn() }
  attachExternalLinks(contents as unknown as WebContents)
  const handler = contents.setWindowOpenHandler.mock.calls[0]![0] as (details: HandlerDetails) => { action: string }
  expect(mocks.openExternal).not.toHaveBeenCalled()
  for (const url of ["https://example.invalid/continue", "http://localhost:3000/login"]) {
    expect(handler({ url } as HandlerDetails)).toEqual({ action: "deny" })
    expect(mocks.openExternal).toHaveBeenLastCalledWith(url)
  }
  for (const url of ["javascript:alert(1)", "file:///tmp/private", "custom://login", "not a URL"]) expect(handler({ url } as HandlerDetails)).toEqual({ action: "deny" })
  expect(mocks.openExternal).toHaveBeenCalledTimes(2)
})

test("allows any same-origin renderer route carrying a window descriptor without coupling to business pages", () => {
  const contents = { setWindowOpenHandler: vi.fn() }
  const sessionUrl = "deskfleet-app://bundle/index.html#/sessions/30?window=chromeless&team=7&machine=101"
  const chromelessUrl = "deskfleet-app://bundle/index.html#/machines/101/control?window=chromeless&team=7&tab=desktop"
  const arbitraryRouteUrl = "deskfleet-app://bundle/index.html#/schedules/nightly?window=chromeless&team=7&machine=101"
  const machineUrl = "deskfleet-app://bundle/index.html#/?window=machine&machine=101&team=7"
  const workspaceUrl = "deskfleet-app://bundle/index.html#/workspaces/ws-20/agent?window=workspace&machine=101&workspaceId=ws-20&team=7"

  expect(parseRendererWindowUrl(sessionUrl)).toMatchObject({ mode: "chromeless", path: "/sessions/30", teamId: "7", machineId: "101" })
  expect(parseRendererWindowUrl(chromelessUrl)).toMatchObject({ mode: "chromeless", path: "/machines/101/control", teamId: "7", machineId: "101" })
  expect(parseRendererWindowUrl(arbitraryRouteUrl)).toMatchObject({ mode: "chromeless", path: "/schedules/nightly", teamId: "7", machineId: "101" })
  expect(parseRendererWindowUrl(machineUrl)).toMatchObject({ mode: "machine", machineId: "101", teamId: "7" })
  expect(parseRendererWindowUrl(workspaceUrl)).toMatchObject({ mode: "workspace", machineId: "101", workspaceId: "ws-20", teamId: "7" })

  for (const url of [sessionUrl, chromelessUrl, arbitraryRouteUrl, machineUrl, workspaceUrl]) {
    expect(isAuxiliaryRendererUrl(url)).toBe(true)
  }
  expect(isAuxiliaryRendererUrl("deskfleet-app://bundle/index.html#/sessions/30")).toBe(false)
  expect(isAuxiliaryRendererUrl("deskfleet-app://bundle/index.html#/preview?kind=mermaid")).toBe(false)

  const auxiliaryWindowOptions = vi.fn((url: string) =>
    parseRendererWindowUrl(url) ? { width: 1120, height: 780 } : null,
  )
  attachExternalLinks(contents as unknown as WebContents, auxiliaryWindowOptions)
  const handler = contents.setWindowOpenHandler.mock.calls[0]![0] as (details: HandlerDetails) => { action: string; overrideBrowserWindowOptions?: unknown }
  expect(handler({ url: sessionUrl } as HandlerDetails)).toEqual({
    action: "allow",
    overrideBrowserWindowOptions: { width: 1120, height: 780 },
  })
  expect(handler({ url: "http://127.0.0.1:5173/#/sessions/30?window=chromeless&machine=101" } as HandlerDetails)).toEqual({
    action: "allow",
    overrideBrowserWindowOptions: { width: 1120, height: 780 },
  })

  auxiliaryWindowOptions.mockReturnValueOnce(null)
  expect(handler({ url: sessionUrl } as HandlerDetails)).toEqual({ action: "deny" })
  expect(mocks.openExternal).not.toHaveBeenCalled()
})
