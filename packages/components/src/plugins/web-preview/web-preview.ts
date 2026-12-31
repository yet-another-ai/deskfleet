import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { PortForwardHost, PortForwardTarget, PortsApi } from "@deskfleet/client/ports"

export type WebPreviewProtocol = "http:" | "https:"

export interface WebPreviewTarget {
  protocol: WebPreviewProtocol
  host: PortForwardHost
  port: number
  path: string
}

export interface WebPreviewViewportPreset {
  id: "mobile" | "tablet" | "laptop" | "desktop"
  width: number
  height: number
}

export type WebPreviewViewport = { mode: "responsive" } | { mode: "fixed"; width: number; height: number }

export const WEB_PREVIEW_VIEWPORT_MIN = 240
export const WEB_PREVIEW_VIEWPORT_MAX = 3840
export const WEB_PREVIEW_VIEWPORT_PRESETS: readonly WebPreviewViewportPreset[] = [
  { id: "mobile", width: 390, height: 844 },
  { id: "tablet", width: 768, height: 1024 },
  { id: "laptop", width: 1280, height: 800 },
  { id: "desktop", width: 1440, height: 900 },
]

export function clampWebPreviewDimension(value: number): number {
  return Number.isFinite(value)
    ? Math.min(WEB_PREVIEW_VIEWPORT_MAX, Math.max(WEB_PREVIEW_VIEWPORT_MIN, Math.round(value)))
    : WEB_PREVIEW_VIEWPORT_MIN
}

export function computeWebPreviewFitScale(w: number, h: number, cw: number, ch: number, padding = 32): number {
  if (w <= 0 || h <= 0 || cw <= 0 || ch <= 0) return 1
  return Math.max(0.1, Math.min(1, Math.max(1, cw - padding) / w, Math.max(1, ch - padding) / h))
}

function defaultPortForProtocol(protocol: WebPreviewProtocol): number {
  return protocol === "https:" ? 443 : 80
}

function normalizeHost(hostname: string): PortForwardHost | null {
  const lower = hostname.toLowerCase()
  if (lower === "localhost") return "localhost"
  if (lower === "127.0.0.1") return "127.0.0.1"
  if (lower === "[::1]" || lower === "::1") return "::1"
  return null
}

function formatLoopbackHostPort(
  host: PortForwardHost,
  port: number,
  protocol: WebPreviewProtocol = "http:",
): string {
  const formattedHost = host === "::1" ? "[::1]" : host
  return port === defaultPortForProtocol(protocol) ? formattedHost : `${formattedHost}:${port}`
}

/** Parses a loopback port shorthand (`5173`, `:5173/docs`) or HTTP/HTTPS loopback URL. */
export function parseWebPreviewInput(raw: string): WebPreviewTarget | null {
  if (typeof raw !== "string" || raw.includes("\0")) return null
  const trimmed = raw.trim()
  if (!trimmed || /\s/u.test(trimmed)) return null

  const shorthand = trimmed.match(/^:?(\d{1,5})([/?#].*)?$/u)
  const candidate = shorthand
    ? `http://localhost:${shorthand[1]}${!shorthand[2] || shorthand[2].startsWith("/") ? (shorthand[2] ?? "/") : `/${shorthand[2]}`}`
    : /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//u.test(trimmed)
      ? trimmed
      : /^(?:localhost|127\.0\.0\.1|\[::1\])(?=$|[:/?#])/iu.test(trimmed)
        ? `http://${trimmed}`
        : ""
  if (!candidate) return null

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username !== "" || parsed.password !== "") {
    return null
  }
  const protocol: WebPreviewProtocol = parsed.protocol
  const host = normalizeHost(parsed.hostname)
  if (!host) return null

  const port = parsed.port === "" ? defaultPortForProtocol(protocol) : Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null

  return {
    protocol,
    host,
    port,
    path: `${parsed.pathname}${parsed.search}${parsed.hash}`,
  }
}

export function normalizeWebPreviewUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const parsed = parseWebPreviewInput(raw)
  return parsed ? formatWebPreviewUrl(parsed) : null
}

export function formatWebPreviewUrl(target: WebPreviewTarget, includeRootSlash = false): string {
  const path = target.path && (includeRootSlash || target.path !== "/")
    ? (target.path.startsWith("/") ? target.path : `/${target.path}`)
    : ""
  return `${target.protocol}//${formatLoopbackHostPort(target.host, target.port, target.protocol)}${path}`
}

/**
 * Formats the local tunneled URL for a remote loopback forward, preserving `http:` vs `https:`
 * and `localhost` vs `127.0.0.1` (for TLS SNI, X.509 SANs, and dev-server host checks) while
 * mapping `[::1]` to `127.0.0.1` so Desktop CSP `frame-src` permits framing.
 */
export function formatForwardedLoopbackUrl(
  target: WebPreviewTarget,
  localPort: number,
  includeRootSlash = true,
): string {
  const forwardedHost: PortForwardHost = target.host === "localhost" ? "localhost" : "127.0.0.1"
  return formatWebPreviewUrl(
    {
      protocol: target.protocol,
      host: forwardedHost,
      port: localPort,
      path: target.path,
    },
    includeRootSlash,
  )
}

export function formatWebPreviewTabTitle(
  target?: WebPreviewTarget | string | null,
  fallback = "Web Preview",
): string {
  const resolved = typeof target === "string" ? parseWebPreviewInput(target) : target
  return resolved ? formatLoopbackHostPort(resolved.host, resolved.port, resolved.protocol) : fallback
}

/** Parses an explicit `http://` or `https://` loopback URL (`localhost`, `127.0.0.1`, `[::1]`). */
export function parseLoopbackUrl(raw: string): WebPreviewTarget | null {
  return typeof raw === "string" && /^https?:\/\//iu.test(raw.trim()) ? parseWebPreviewInput(raw) : null
}

/** Picks an existing entry matching `protocol://host:port` first, falling back to the first blank entry. */
export function findReusableWebPreview<T>(
  items: Iterable<T>,
  getUrl: (item: T) => unknown,
  target: WebPreviewTarget,
): T | undefined {
  let blank: T | undefined
  for (const item of items) {
    const url = getUrl(item)
    const existing = typeof url === "string" ? parseWebPreviewInput(url) : null
    if (existing) {
      if (existing.protocol === target.protocol && existing.host === target.host && existing.port === target.port) {
        return item
      }
    } else if (!blank) blank = item
  }
  return blank
}

const externalForwardIds = new WeakMap<PortsApi, Map<string, string>>()

async function openExternalUrl(client: Pick<DeskfleetDesktopApi, "openExternal">, url: string): Promise<string> {
  if (client.openExternal) await client.openExternal(url)
  else window.open(url, "_blank", "noopener,noreferrer")
  return url
}

/** Opens a loopback target in the system browser, reusing or starting an app-owned forward on remote machines. */
export async function openLoopbackTargetExternally(options: {
  client: Pick<DeskfleetDesktopApi, "openExternal">
  ports?: PortsApi
  target: WebPreviewTarget
  local: boolean
  portTarget?: PortForwardTarget
  unavailableMessage?: string
}): Promise<string> {
  if (options.local) return openExternalUrl(options.client, formatWebPreviewUrl(options.target, true))
  const { ports, portTarget, target } = options
  if (!ports || !portTarget) throw new Error(options.unavailableMessage ?? "Port forwarding is unavailable")
  let cache = externalForwardIds.get(ports)
  if (!cache) externalForwardIds.set(ports, cache = new Map())
  const key = JSON.stringify([portTarget.teamId, portTarget.machineId, target.host, target.port])
  const cachedId = cache.get(key)
  const active = cachedId ? (await ports.list().catch(() => [])).find(entry => entry.id === cachedId) : undefined
  if (cachedId && !active) cache.delete(key)
  let localPort = active?.localPort
  if (localPort === undefined) {
    const started = await ports.start({ target: portTarget, targetHost: target.host, targetPort: target.port })
    cache.set(key, started.id)
    localPort = started.localPort
  }
  return openExternalUrl(options.client, formatForwardedLoopbackUrl(target, localPort, true))
}
