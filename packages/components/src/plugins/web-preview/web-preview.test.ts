import { expect, test, vi } from "vitest"
import type { PortForward, PortsApi } from "@deskfleet/client/ports"
import {
  clampWebPreviewDimension,
  computeWebPreviewFitScale,
  findReusableWebPreview,
  formatForwardedLoopbackUrl,
  formatWebPreviewTabTitle,
  formatWebPreviewUrl,
  normalizeWebPreviewUrl,
  openLoopbackTargetExternally,
  parseLoopbackUrl,
  parseWebPreviewInput,
  WEB_PREVIEW_VIEWPORT_MAX,
  WEB_PREVIEW_VIEWPORT_MIN,
} from "./web-preview.ts"

test("parses port shorthands and HTTP/HTTPS loopback URLs while rejecting non-loopback or unsafe inputs", () => {
  expect(parseWebPreviewInput("5173")).toEqual({ protocol: "http:", host: "localhost", port: 5173, path: "/" })
  expect(parseWebPreviewInput(":3000/docs?tab=1#top")).toEqual({ protocol: "http:", host: "localhost", port: 3000, path: "/docs?tab=1#top" })
  expect(parseWebPreviewInput("localhost:4321/app")).toEqual({ protocol: "http:", host: "localhost", port: 4321, path: "/app" })
  expect(parseWebPreviewInput("http://127.0.0.1:8080/api")).toEqual({ protocol: "http:", host: "127.0.0.1", port: 8080, path: "/api" })
  expect(parseWebPreviewInput("https://localhost:5173/dashboard")).toEqual({ protocol: "https:", host: "localhost", port: 5173, path: "/dashboard" })
  expect(parseWebPreviewInput("https://[::1]:9443/metrics")).toEqual({ protocol: "https:", host: "::1", port: 9443, path: "/metrics" })
  expect(parseWebPreviewInput("http://localhost")).toEqual({ protocol: "http:", host: "localhost", port: 80, path: "/" })
  expect(parseWebPreviewInput("https://localhost")).toEqual({ protocol: "https:", host: "localhost", port: 443, path: "/" })

  for (const invalid of [
    "",
    "   ",
    "0",
    "65536",
    "ftp://localhost:5173",
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///tmp/index.html",
    "http://user:pass@localhost:5173",
    "https://user:pass@localhost:5173",
    "example.com:3000",
    "http://192.168.1.2:3000",
    "https://192.168.1.2:3000",
    "http://127.0.0.2:3000",
    "http://0.0.0.0:3000",
    "http://localhost:5173\0",
  ]) {
    expect(parseWebPreviewInput(invalid)).toBeNull()
  }
})

test("formats logical and forwarded URLs preserving scheme, default ports, and localhost SNI host", () => {
  const target = parseWebPreviewInput("localhost:5173/dashboard?a=1")!
  const root = parseWebPreviewInput("5173")!
  const httpsTarget = parseWebPreviewInput("https://localhost:5173/app?tls=1")!
  const httpsDefault = parseWebPreviewInput("https://localhost/login")!
  const httpsPort80 = parseWebPreviewInput("https://localhost:80/alt")!
  const httpPort443 = parseWebPreviewInput("http://localhost:443/alt")!
  const ipv6Https = parseWebPreviewInput("https://[::1]:8443/v6")!

  expect(formatWebPreviewUrl(target)).toBe("http://localhost:5173/dashboard?a=1")
  expect(formatWebPreviewUrl(root)).toBe("http://localhost:5173")
  expect(formatWebPreviewUrl(root, true)).toBe("http://localhost:5173/")
  expect(formatWebPreviewUrl(httpsTarget)).toBe("https://localhost:5173/app?tls=1")
  expect(formatWebPreviewUrl(httpsDefault)).toBe("https://localhost/login")
  expect(formatWebPreviewUrl(httpsPort80)).toBe("https://localhost:80/alt")
  expect(formatWebPreviewUrl(httpPort443)).toBe("http://localhost:443/alt")
  expect(formatWebPreviewUrl(parseWebPreviewInput("[::1]:8080")!)).toBe("http://[::1]:8080")
  expect(normalizeWebPreviewUrl("http://localhost:5173/")).toBe("http://localhost:5173")
  expect(normalizeWebPreviewUrl("https://localhost:5173/")).toBe("https://localhost:5173")
  expect(normalizeWebPreviewUrl("https://localhost:443/")).toBe("https://localhost")

  expect(formatForwardedLoopbackUrl(httpsTarget, 45123)).toBe("https://localhost:45123/app?tls=1")
  expect(formatForwardedLoopbackUrl(parseWebPreviewInput("http://127.0.0.1:8080/api")!, 45124)).toBe("http://127.0.0.1:45124/api")
  expect(formatForwardedLoopbackUrl(ipv6Https, 45125)).toBe("https://127.0.0.1:45125/v6")

  expect(formatWebPreviewTabTitle(target)).toBe("localhost:5173")
  expect(formatWebPreviewTabTitle(httpsDefault)).toBe("localhost")
  expect(formatWebPreviewTabTitle(httpsPort80)).toBe("localhost:80")
  expect(formatWebPreviewTabTitle(httpPort443)).toBe("localhost:443")
  expect(formatWebPreviewTabTitle("https://[::1]:8080/app")).toBe("[::1]:8080")
  expect(formatWebPreviewTabTitle(null, "Web Preview")).toBe("Web Preview")

  const entries = [{ url: "http://localhost:5173" }, { url: "https://localhost:5173" }]
  expect(findReusableWebPreview(entries, e => e.url, httpsTarget)).toBe(entries[1])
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

test("parses explicit http and https loopback URLs for conversation links", () => {
  expect(parseLoopbackUrl("http://localhost:5173/docs?x=1#s")).toEqual({
    protocol: "http:",
    host: "localhost",
    port: 5173,
    path: "/docs?x=1#s",
  })
  expect(parseLoopbackUrl("https://localhost:8443/app")).toEqual({
    protocol: "https:",
    host: "localhost",
    port: 8443,
    path: "/app",
  })
  expect(parseLoopbackUrl("http://127.0.0.1:8080")).toEqual({ protocol: "http:", host: "127.0.0.1", port: 8080, path: "/" })
  expect(parseLoopbackUrl("http://[::1]:3000/api")).toEqual({ protocol: "http:", host: "::1", port: 3000, path: "/api" })

  for (const rejected of [
    "5173",
    ":5173/docs",
    "localhost:5173",
    "http://example.com:5173",
    "https://example.com:5173",
    "http://user:pass@localhost:5173",
  ]) {
    expect(parseLoopbackUrl(rejected)).toBeNull()
  }
})

test("opens local loopback URLs directly and preserves localhost/https on remote port forwards", async () => {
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

  const target = parseLoopbackUrl("https://localhost:5173/docs?tab=1")!
  await openLoopbackTargetExternally({ client: { openExternal }, ports, target, local: true })
  expect(ports.start).not.toHaveBeenCalled()
  expect(openExternal).toHaveBeenLastCalledWith("https://localhost:5173/docs?tab=1")

  const portTarget = { teamId: "team-1", machineId: "machine-1" }
  await openLoopbackTargetExternally({ client: { openExternal }, ports, target, local: false, portTarget })
  expect(ports.start).toHaveBeenCalledTimes(1)
  expect(openExternal).toHaveBeenLastCalledWith("https://localhost:45001/docs?tab=1")

  const nextPath = parseLoopbackUrl("https://localhost:5173/settings")!
  await openLoopbackTargetExternally({ client: { openExternal }, ports, target: nextPath, local: false, portTarget })
  expect(ports.start).toHaveBeenCalledTimes(1)
  expect(openExternal).toHaveBeenLastCalledWith("https://localhost:45001/settings")

  active.clear()
  await openLoopbackTargetExternally({ client: { openExternal }, ports, target: nextPath, local: false, portTarget })
  expect(ports.start).toHaveBeenCalledTimes(2)
  expect(openExternal).toHaveBeenLastCalledWith("https://localhost:45002/settings")
})
