import { expect, test, vi } from "vitest"
import type { PortForward, PortsApi } from "@deskfleet/client/ports"
import {
  clampWebPreviewDimension,
  computeWebPreviewFitScale,
  formatWebPreviewTabTitle,
  formatWebPreviewUrl,
  isWebPreviewSupported,
  normalizeWebPreviewUrl,
  openLoopbackTargetExternally,
  parseLoopbackHttpUrl,
  parseWebPreviewInput,
  WEB_PREVIEW_VIEWPORT_MAX,
  WEB_PREVIEW_VIEWPORT_MIN,
} from "./web-preview.ts"

test("parses port shorthands and loopback URLs while rejecting non-loopback or non-HTTP inputs", () => {
  expect(parseWebPreviewInput("5173")).toEqual({ host: "localhost", port: 5173, path: "/" })
  expect(parseWebPreviewInput(":3000/docs?tab=1#top")).toEqual({ host: "localhost", port: 3000, path: "/docs?tab=1#top" })
  expect(parseWebPreviewInput("localhost:4321/app")).toEqual({ host: "localhost", port: 4321, path: "/app" })
  expect(parseWebPreviewInput("http://127.0.0.1:8080/api")).toEqual({ host: "127.0.0.1", port: 8080, path: "/api" })
  expect(parseWebPreviewInput("http://[::1]:9000/metrics")).toEqual({ host: "::1", port: 9000, path: "/metrics" })
  expect(parseWebPreviewInput("http://localhost")).toEqual({ host: "localhost", port: 80, path: "/" })

  for (const invalid of [
    "",
    "   ",
    "0",
    "65536",
    "https://localhost:5173",
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///tmp/index.html",
    "http://user:pass@localhost:5173",
    "example.com:3000",
    "http://192.168.1.2:3000",
    "http://127.0.0.2:3000",
    "http://0.0.0.0:3000",
    "http://localhost:5173\0",
  ]) {
    expect(parseWebPreviewInput(invalid)).toBeNull()
  }
})

test("formats URLs, normalizes stored URLs, formats tab titles, and gates platforms", () => {
  const target = parseWebPreviewInput("localhost:5173/dashboard?a=1")!
  const root = parseWebPreviewInput("5173")!
  expect(formatWebPreviewUrl(target)).toBe("http://localhost:5173/dashboard?a=1")
  expect(formatWebPreviewUrl(root)).toBe("http://localhost:5173")
  expect(formatWebPreviewUrl(root, true)).toBe("http://localhost:5173/")
  expect(formatWebPreviewUrl(parseWebPreviewInput("[::1]:8080")!)).toBe("http://[::1]:8080")
  expect(normalizeWebPreviewUrl("http://localhost:5173/")).toBe("http://localhost:5173")
  expect(normalizeWebPreviewUrl("https://localhost:5173")).toBeNull()

  expect(formatWebPreviewTabTitle(target)).toBe("localhost:5173")
  expect(formatWebPreviewTabTitle("http://[::1]:8080/app")).toBe("[::1]:8080")
  expect(formatWebPreviewTabTitle(null, "Web Preview")).toBe("Web Preview")

  expect(isWebPreviewSupported({ platform: "darwin" })).toBe(true)
  expect(isWebPreviewSupported({ platform: "web" })).toBe(false)
  expect(isWebPreviewSupported({ platform: "web", mobile: true })).toBe(false)
  expect(isWebPreviewSupported({ platform: "web", mobile: true, ports: {} as never })).toBe(true)
})

test("clamps and scales web preview viewports", () => {
  expect(clampWebPreviewDimension(100)).toBe(WEB_PREVIEW_VIEWPORT_MIN)
  expect(clampWebPreviewDimension(9999)).toBe(WEB_PREVIEW_VIEWPORT_MAX)
  expect(clampWebPreviewDimension(390.6)).toBe(391)
  expect(clampWebPreviewDimension(Number.NaN)).toBe(WEB_PREVIEW_VIEWPORT_MIN)

  expect(computeWebPreviewFitScale(390, 844, 0, 0)).toBe(1)
  expect(computeWebPreviewFitScale(390, 844, 1200, 1200)).toBe(1)
  expect(computeWebPreviewFitScale(1440, 900, 752, 932, 32)).toBeCloseTo(0.5, 4)
})

test("parses only explicit http loopback URLs for conversation links", () => {
  expect(parseLoopbackHttpUrl("http://localhost:5173/docs?x=1#s")).toEqual({
    host: "localhost",
    port: 5173,
    path: "/docs?x=1#s",
  })
  expect(parseLoopbackHttpUrl("http://127.0.0.1:8080")).toEqual({ host: "127.0.0.1", port: 8080, path: "/" })
  expect(parseLoopbackHttpUrl("http://[::1]:3000/api")).toEqual({ host: "::1", port: 3000, path: "/api" })

  for (const rejected of [
    "5173",
    ":5173/docs",
    "localhost:5173",
    "https://localhost:5173",
    "http://example.com:5173",
    "http://user:pass@localhost:5173",
  ]) {
    expect(parseLoopbackHttpUrl(rejected)).toBeNull()
  }
})

test("opens local loopback URLs directly and reuses active external port forwards on remote machines", async () => {
  const openExternal = vi.fn(async (_url: string) => {})
  const active = new Map<string, PortForward>()
  let seq = 0
  const ports: PortsApi = {
    start: vi.fn(async req => {
      const id = `ext-${++seq}`
      const forward: PortForward = {
        id,
        target: req.target,
        targetHost: req.targetHost ?? "127.0.0.1",
        targetPort: req.targetPort,
        localHost: "127.0.0.1",
        localPort: 45000 + seq,
      }
      active.set(id, forward)
      return forward
    }),
    stop: vi.fn(async id => { active.delete(id) }),
    list: vi.fn(async () => [...active.values()]),
  }

  const target = parseLoopbackHttpUrl("http://localhost:5173/docs?tab=1")!
  await openLoopbackTargetExternally({ client: { openExternal, ports }, target, local: true })
  expect(ports.start).not.toHaveBeenCalled()
  expect(openExternal).toHaveBeenLastCalledWith("http://localhost:5173/docs?tab=1")

  const portTarget = { teamId: "team-1", machineId: "machine-1" }
  await openLoopbackTargetExternally({ client: { openExternal, ports }, target, local: false, portTarget })
  expect(ports.start).toHaveBeenCalledTimes(1)
  expect(openExternal).toHaveBeenLastCalledWith("http://127.0.0.1:45001/docs?tab=1")

  // Subsequent external open on the same origin reuses the live forward and updates the path.
  const nextPath = parseLoopbackHttpUrl("http://localhost:5173/settings")!
  await openLoopbackTargetExternally({ client: { openExternal, ports }, target: nextPath, local: false, portTarget })
  expect(ports.start).toHaveBeenCalledTimes(1)
  expect(openExternal).toHaveBeenLastCalledWith("http://127.0.0.1:45001/settings")

  // Once the forward is stopped, opening externally starts a fresh listener.
  active.clear()
  await openLoopbackTargetExternally({ client: { openExternal, ports }, target: nextPath, local: false, portTarget })
  expect(ports.start).toHaveBeenCalledTimes(2)
  expect(openExternal).toHaveBeenLastCalledWith("http://127.0.0.1:45002/settings")
})
