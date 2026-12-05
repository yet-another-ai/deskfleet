import type { DesktopErrorReason } from "./desktop-media.ts"

export type RequestFailureKind = "network" | "timeout" | "cancelled" | "http" | "decode"
export type RequestTransport = "node_fetch" | "browser_fetch" | "electron_net"
export type RequestTrigger = "user" | "background" | "unknown"
export interface CentralRequestDiagnostics {
  method: string
  route: string
  rpcMethod?: string
  elapsedMs: number
  causes: Array<{ name: string; code?: string; syscall?: string }>
  kind: RequestFailureKind
  transport: RequestTransport
  phase: "fetch" | "response_body"
  status?: number
  apiErrorCode?: string
  requestId?: string
  spannedSuspend?: boolean
  trigger?: RequestTrigger
  online?: boolean
  visibility?: "visible" | "hidden"
}

export interface SerializedCentralRequestError {
  name: string
  message: string
  stack?: string
  diagnostics: CentralRequestDiagnostics
}

// Only route templates leave the transport; unmatched paths carry no segments.
const routes = [
  "/api/me", "/api/me/telemetry-consent", "/api/site", "/api/network-configuration", "/api/teams", "/api/invites/accept",
  "/api/push/subscription", "/api/integrations/github", "/api/integrations/github/pull-request",
  "/api/integrations/github/repository-items", "/api/integrations/github/authorization/start",
  "/api/auth/config", "/api/auth/start", "/api/auth/exchange", "/api/auth/login", "/api/auth/logout", "/api/auth/register",
  "/api/auth/verify", "/api/auth/recovery", "/api/auth/recovery/complete", "/api/auth/password",
  "/api/auth/email", "/api/auth/email/verify", "/api/auth/desktop/complete",
  "/api/auth/github/start", "/api/auth/google/start", "/api/auth/captcha", "/api/auth/captcha/challenge",
  "/api/auth/registration", "/api/auth/reauthenticate", "/api/auth/account-deletion",
  "/api/auth/reauthenticate/methods", "/api/auth/reauthenticate/email", "/api/auth/reauthenticate/email/verify",
  "/api/auth/sessions", "/api/auth/sessions/renew", "/api/auth/sessions/revoke-all", "/api/auth/sessions/:sessionId",
  "/api/auth/passkeys", "/api/auth/passkeys/login", "/api/auth/passkeys/login/options",
  "/api/auth/passkeys/reauthenticate", "/api/auth/passkeys/reauthenticate/options",
  "/api/auth/passkeys/register", "/api/auth/passkeys/register/options", "/api/auth/passkeys/:passkeyId",
  "/api/admin/site-settings", "/api/admin/turn-settings", "/api/admin/cloudflare-turn-settings",
  "/api/admin/credit-rates", "/api/admin/plan-quotas", "/api/admin/plan-quotas/:plan", "/api/admin/usage-trends",
  "/api/admin/users", "/api/admin/users/:userId/disabled",
  "/api/admin/account-deletion-requests", "/api/admin/account-deletion-requests/:requestId/review",
  "/api/admin/teams", "/api/admin/teams/:teamId/grant",
  "/api/teams/:teamId", "/api/teams/:teamId/billing", "/api/teams/:teamId/billing/checkout",
  "/api/teams/:teamId/billing/portal", "/api/teams/:teamId/turn-settings", "/api/teams/:teamId/machines", "/api/teams/:teamId/members",
  "/api/teams/:teamId/members/:userId", "/api/teams/:teamId/usage", "/api/teams/:teamId/ai-usage",
  "/api/teams/:teamId/ai-usage/sessions", "/api/teams/:teamId/invites", "/api/teams/:teamId/ownership",
  "/api/teams/:teamId/search", "/api/teams/:teamId/machines/:machineId/schedules",
  "/api/teams/:teamId/super-agent/availability", "/api/teams/:teamId/super-agent/sessions", "/api/teams/:teamId/super-agent/usage",
  "/api/teams/:teamId/super-agent/sessions/:sessionId/conclusions", "/api/teams/:teamId/super-agent/sessions/:sessionId/messages", "/api/teams/:teamId/super-agent/sessions/:sessionId/stream",
  "/api/teams/:teamId/machines/:machineId", "/api/teams/:teamId/machines/:machineId/catalog", "/api/teams/:teamId/machines/:machineId/sessions",
  "/api/teams/:teamId/machines/:machineId/sessions/:sessionId", "/api/teams/:teamId/machines/:machineId/sessions/:sessionId/events",
  "/api/teams/:teamId/machines/:machineId/rpc", "/api/peers", "/api/peers/local", "/api/peers/:peerId",
  "/api/peers/:peerId/offer", "/api/peers/:peerId/start", "/api/peers/:peerId/candidate",
].map(route => ({ route, pattern: new RegExp(`^${route.replace(/:[A-Za-z]+/gu, "[^/]+")}$`, "u") }))

const rpcMethods = new Set([
  "_deskfleet/agent/configuration", "_deskfleet/agent/usage", "_deskfleet/session/configuration", "_deskfleet/session/configure", "_deskfleet/session/switch-agent",
  "_deskfleet/session/create", "_deskfleet/session/fork", "_deskfleet/session/archive", "_deskfleet/session/restore",
  "_deskfleet/session/rename", "_deskfleet/session/yolo", "_deskfleet/session/delete", "_deskfleet/session/read", "_deskfleet/session/unread", "_deskfleet/session/list",
  "_deskfleet/session/subscribe", "_deskfleet/session/history", "_deskfleet/command/get", "_deskfleet/git/branches",
  "catalogList", "workspaceCreate", "workspaceUpdate", "workspaceDelete", "directoryList",
  "providerList", "providerCreate", "providerUpdate", "providerRemove", "providerTest", "providerProbe", "providerDiscoverWorkspaces", "providerDiscoverMcpServers", "providerInstall", "providerLogin", "providerUpgrade",
  "capabilities", "systemStatus", "terminalList", "terminalDial", "terminalHangup",
  "scheduleList", "scheduleCreate", "scheduleUpdate", "scheduleDelete", "scheduleRun",
  "mcpServerList", "mcpServerCreate", "mcpServerUpdate", "mcpServerRemove",
])
const errorNames = new Set([
  "Error", "TypeError", "SyntaxError", "AggregateError", "AbortError", "TimeoutError", "SocketError",
  "ConnectTimeoutError", "HeadersTimeoutError", "BodyTimeoutError", "RequestAbortedError",
])
const errorCodes = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "EACCES", "EPERM",
  "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_GET_ISSUER_CERT",
  "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE", "ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT",
  "UND_ERR_DESTROYED", "UND_ERR_ABORTED",
])
const chromiumNetErrorCodes = new Set([
  "net::ERR_CONNECTION_RESET", "net::ERR_CONNECTION_CLOSED", "net::ERR_CONNECTION_REFUSED", "net::ERR_CONNECTION_ABORTED",
  "net::ERR_CONNECTION_FAILED", "net::ERR_CONNECTION_TIMED_OUT", "net::ERR_TIMED_OUT", "net::ERR_SOCKET_NOT_CONNECTED",
  "net::ERR_ADDRESS_UNREACHABLE", "net::ERR_EMPTY_RESPONSE", "net::ERR_ABORTED",
  "net::ERR_INTERNET_DISCONNECTED", "net::ERR_NETWORK_CHANGED", "net::ERR_NETWORK_IO_SUSPENDED",
  "net::ERR_NAME_NOT_RESOLVED", "net::ERR_NAME_RESOLUTION_FAILED",
  "net::ERR_HTTP2_PROTOCOL_ERROR", "net::ERR_HTTP2_INADEQUATE_TRANSPORT_SECURITY", "net::ERR_QUIC_PROTOCOL_ERROR",
  "net::ERR_INCOMPLETE_CHUNKED_ENCODING", "net::ERR_CONTENT_DECODING_FAILED", "net::ERR_CONTENT_LENGTH_MISMATCH",
  "net::ERR_SSL_PROTOCOL_ERROR", "net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH", "net::ERR_CERT_COMMON_NAME_INVALID",
  "net::ERR_CERT_DATE_INVALID", "net::ERR_CERT_AUTHORITY_INVALID", "net::ERR_CERT_REVOKED", "net::ERR_CERT_INVALID",
  "net::ERR_PROXY_CONNECTION_FAILED", "net::ERR_TUNNEL_CONNECTION_FAILED",
])
const chromiumNetErrorPattern = /\b(net::ERR_[A-Z0-9_]+)\b/u
// Only fixed API failure codes belong in telemetry; response bodies may contain private values.
const apiErrorCodes = new Set([
  "invalid_request", "unauthorized", "invalid_credentials", "forbidden", "internal", "not_found", "conflict", "rate_limited",
  "machine_offline", "machine_busy", "daemon_timeout", "daemon_error", "turn_service_unavailable",
  "github_unavailable", "github_repository_inaccessible",
  "super_agent_disabled", "super_agent_unavailable", "super_agent_conflict",
])
const syscalls = new Set(["connect", "read", "write", "getaddrinfo", "getnameinfo", "shutdown"])
// Server correlation headers are UUIDs; reject arbitrary values before telemetry.
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

function sanitizeRequestId(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed && requestIdPattern.test(trimmed) ? trimmed.toLowerCase() : undefined
}

function errorName(value: unknown): string {
  return typeof value === "string" && errorNames.has(value) ? value : "Error"
}

function errorCode(value: { code?: unknown; message?: unknown }): string | undefined {
  if (typeof value.code === "string" && errorCodes.has(value.code)) return value.code
  if (typeof value.message === "string") {
    const match = chromiumNetErrorPattern.exec(value.message)
    if (match && chromiumNetErrorCodes.has(match[1]!)) return match[1]
  }
  return undefined
}

function causesOf(error: unknown): CentralRequestDiagnostics["causes"] {
  const pending = [error]
  const seen = new Set<unknown>()
  const causes: CentralRequestDiagnostics["causes"] = []
  while (pending.length && causes.length < 8) {
    const next = pending.shift()
    if (!next || typeof next !== "object" || seen.has(next)) continue
    seen.add(next)
    const value = next as { name?: unknown; code?: unknown; message?: unknown; syscall?: unknown; cause?: unknown }
    const code = errorCode(value)
    const syscall = typeof value.syscall === "string" && syscalls.has(value.syscall) ? value.syscall : undefined
    causes.push({ name: errorName(value.name), ...(code && { code }), ...(syscall && { syscall }) })
    if (value.cause) pending.push(value.cause)
    if (next instanceof AggregateError) pending.push(...next.errors.slice(0, 8))
  }
  return causes
}

/** A failed central request retains its local cause and an IPC-safe diagnostic summary. */
export class CentralRequestError extends Error {
  readonly diagnostics: CentralRequestDiagnostics
  constructor(message: string, diagnostics: CentralRequestDiagnostics, options?: ErrorOptions) {
    super(message, options)
    this.name = errorName(options?.cause instanceof Error ? options.cause.name : undefined)
    this.diagnostics = diagnostics
  }
}

/** Transport, gateway, and offline/busy failures indicate the target machine cannot accept follow-up RPCs right now. */
export function isMachineUnreachableError(error: unknown): boolean {
  if (!(error instanceof CentralRequestError)) return false
  const { kind, status, apiErrorCode } = error.diagnostics
  if (kind === "network" || kind === "timeout") return true
  if (kind !== "http") return false
  return status === 502 || status === 503 || status === 504
    || apiErrorCode === "machine_offline" || apiErrorCode === "machine_busy" || apiErrorCode === "daemon_timeout"
}

export class HttpError extends CentralRequestError {
  readonly status: number
  readonly reason?: DesktopErrorReason
  readonly code?: string
  /** Local response metadata; excluded from the serialized diagnostic contract. */
  readonly response?: Response
  constructor(status: number, message: string, reason?: DesktopErrorReason, code?: string, diagnostics?: CentralRequestDiagnostics, options?: ErrorOptions & { response?: Response }) {
    const apiErrorCode = typeof code === "string" && apiErrorCodes.has(code) ? code : undefined
    super(message, {
      ...(diagnostics ?? requestDiagnostics(undefined, { method: "unknown", path: "", elapsedMs: 0, kind: "http", status })),
      ...(apiErrorCode ? { apiErrorCode } : {}),
    }, options)
    this.name = "Error"
    this.status = status
    this.reason = reason
    this.code = code
    this.response = options?.response
  }
}

interface RequestDetails {
  method: string; path: string; body?: unknown; elapsedMs: number
  transport?: RequestTransport; phase?: CentralRequestDiagnostics["phase"]; status?: number
  kind?: RequestFailureKind; signal?: AbortSignal; requestId?: string; spannedSuspend?: boolean
}

export function requestDiagnostics(cause: unknown, request: RequestDetails): CentralRequestDiagnostics {
  const path = request.path.split(/[?#]/u, 1)[0]!
  const route = routes.find(candidate => candidate.pattern.test(path))?.route ?? "unknown"
  const body = request.body && typeof request.body === "object" ? request.body as { method?: unknown } : undefined
  const rpcMethod = route === "/api/teams/:teamId/machines/:machineId/rpc" && typeof body?.method === "string" && rpcMethods.has(body.method) ? body.method : undefined
  const causes = causesOf(cause)
  const timeout = request.signal?.reason?.name === "TimeoutError" || causes.some(value => value.name === "TimeoutError" || value.code === "ETIMEDOUT" || value.code?.endsWith("_TIMEOUT") || value.code?.endsWith("_TIMED_OUT"))
  const kind = request.kind ?? (timeout ? "timeout" : request.signal?.aborted ? "cancelled" : request.phase === "response_body" && cause instanceof SyntaxError ? "decode" : "network")
  const requestId = sanitizeRequestId(request.requestId)
  return {
    method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(request.method) ? request.method : "unknown",
    route, ...(rpcMethod && { rpcMethod }), elapsedMs: Math.max(0, Math.round(request.elapsedMs)), causes,
    kind, transport: request.transport ?? (typeof window === "undefined" ? "node_fetch" : "browser_fetch"),
    phase: request.phase ?? "fetch", ...(request.status !== undefined ? { status: request.status } : {}),
    ...(requestId ? { requestId } : {}),
    ...(request.spannedSuspend ? { spannedSuspend: true } : {}),
  }
}

export function attachRequestStack<T extends Error>(error: T, requestStack?: string): T {
  // Undici can omit its stack entirely; retain the caller captured before await.
  if (requestStack) error.stack = `${error.name}: ${error.message}\n${requestStack.split("\n").slice(1).join("\n")}`
  return error
}

export function centralRequestFailure(cause: unknown, request: RequestDetails, requestStack?: string): CentralRequestError {
  return attachRequestStack(new CentralRequestError(cause instanceof Error ? cause.message : "fetch failed", requestDiagnostics(cause, request), { cause }), requestStack)
}

export function serializeCentralRequestError(error: unknown): SerializedCentralRequestError | undefined {
  if (!(error instanceof CentralRequestError)) return undefined
  // Main-process stacks include user-specific installation directories. Keep
  // bundle names and source coordinates, without sending those local paths.
  const stack = error.stack?.replace(
    /^(\s*at (?:async )?(?:.*? \()?)(?:file:\/\/|[A-Za-z]:[\\/]|\/)(.*?)(:\d+(?::\d+)?\)?\s*)$/gmu,
    (_frame, prefix: string, path: string, suffix: string) => `${prefix}app:///${path.split(/[\\/]/u).at(-1)}${suffix}`,
  )
  return { name: error.name, message: error.message, stack, diagnostics: structuredClone(error.diagnostics) }
}

export function deserializeCentralRequestError(value: SerializedCentralRequestError): CentralRequestError {
  const error = new CentralRequestError(value.message, structuredClone(value.diagnostics))
  error.name = value.name
  error.stack = value.stack
  return error
}
