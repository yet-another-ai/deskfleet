import { expect, test, vi } from "vitest"
import {
  buildRendererWindowHash,
  canOpenRendererWindow,
  openRendererWindowHash,
  parseRendererWindowHash,
  rendererWindowDimensions,
} from "./session-window.ts"

test("attaches and parses generic window descriptors on arbitrary routes without route coupling", () => {
  const controlHash = buildRendererWindowHash("/machines/101/control?tab=desktop&display=1&connect=1", {
    mode: "chromeless",
    teamId: "7",
    machineId: "101",
  })
  expect(parseRendererWindowHash(controlHash)).toMatchObject({
    mode: "chromeless",
    path: "/machines/101/control",
    teamId: "7",
    machineId: "101",
  })

  const arbitraryRouteHash = buildRendererWindowHash("/schedules/daily-sync", {
    mode: "chromeless",
    teamId: "7",
    machineId: "101",
  })
  expect(parseRendererWindowHash(arbitraryRouteHash)).toMatchObject({
    mode: "chromeless",
    path: "/schedules/daily-sync",
    teamId: "7",
    machineId: "101",
  })

  const machineHash = buildRendererWindowHash("/", { mode: "machine", teamId: "7", machineId: "102" })
  expect(parseRendererWindowHash(machineHash)).toEqual({
    mode: "machine",
    path: "/",
    teamId: "7",
    machineId: "102",
    windowKey: JSON.stringify(["machine", "7", "102"]),
  })

  const workspaceHash = buildRendererWindowHash("/workspaces/ws-20/agent?machine=101&team=7", {
    mode: "workspace",
    teamId: "7",
    machineId: "101",
    workspaceId: "ws-20",
  })
  expect(parseRendererWindowHash(workspaceHash)).toEqual({
    mode: "workspace",
    path: "/workspaces/ws-20/agent",
    teamId: "7",
    machineId: "101",
    workspaceId: "ws-20",
    windowKey: JSON.stringify(["workspace", "7", "101", "ws-20"]),
  })

  const defaultWsHash = buildRendererWindowHash("/workspaces/agent", {
    mode: "workspace",
    machineId: "101",
    workspaceId: null,
  })
  expect(parseRendererWindowHash(defaultWsHash)?.workspaceId).toBeNull()

  const panelHash = buildRendererWindowHash("/sessions/42", {
    mode: "chromeless",
    machineId: "101",
    panelId: "web-preview:1",
    panelState: JSON.stringify({ params: { url: "http://localhost:5173" } }),
  })
  expect(parseRendererWindowHash(panelHash)).toMatchObject({
    mode: "chromeless",
    path: "/sessions/42",
    machineId: "101",
    panelId: "web-preview:1",
    panelState: JSON.stringify({ params: { url: "http://localhost:5173" } }),
  })

  expect(parseRendererWindowHash("#/sessions/archived?window=session")).toBeUndefined()
  expect(parseRendererWindowHash("#/sessions/42")).toBeUndefined()
  expect(parseRendererWindowHash("#/?window=workspace&machine=101")).toBeUndefined()
})

test("gates window opening by platform and delegates standalone mobile session scenes to openSessionWindow", () => {
  expect(canOpenRendererWindow({ platform: "darwin" })).toBe(true)
  expect(canOpenRendererWindow({ platform: "web" })).toBe(true)
  expect(canOpenRendererWindow({ platform: "web", mobile: true })).toBe(false)

  const openSessionWindow = vi.fn()
  expect(canOpenRendererWindow(
    { platform: "web", mobile: true, openSessionWindow },
    { mode: "chromeless", path: "/sessions/9" },
  )).toBe(true)
  expect(canOpenRendererWindow({ platform: "web", mobile: true, openSessionWindow })).toBe(false)

  expect(rendererWindowDimensions("chromeless").width).toBe(1120)
  expect(rendererWindowDimensions("machine").width).toBe(1280)
  expect(rendererWindowDimensions("workspace").width).toBe(1280)
  expect(rendererWindowDimensions("full").width).toBe(1360)

  const hash = buildRendererWindowHash("/sessions/9", { mode: "chromeless", machineId: "101" })
  openRendererWindowHash(hash, "chromeless", { openSessionWindow })
  expect(openSessionWindow).toHaveBeenCalledExactlyOnceWith({ sessionId: "9", machineId: "101" })
})
