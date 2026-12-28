import ky, { HTTPError, NetworkError, TimeoutError } from "ky"
import { isDesktopErrorReason } from "./desktop-media.ts"
import { attachRequestStack, CentralRequestError, HttpError, requestDiagnostics, type RequestTransport } from "./request-diagnostics.ts"

export const API_RETRY_STATUS_CODES = [408, 429, 500, 502, 503, 504] as const

export interface ApiRequestOptions {
  method?: string
  json?: unknown
  headers?: HeadersInit
  credentials?: RequestCredentials
  redirect?: RequestRedirect
  signal?: AbortSignal
  fetch?: typeof fetch
  transport?: RequestTransport
  /** Monotonic counter incremented when the host suspends or resumes. */
  suspendEpoch?: () => number
  /** Revalidate machine admission immediately before fetch; failures remain local errors. */
  beforeFetch?: () => void
  timeoutMs?: number
  totalTimeoutMs?: number
  /** Writes require an explicit server-side idempotency guarantee before opting in. */
  idempotent?: boolean
  /** Allow one fresh attempt only after a structured machine_offline response. */
  retryMachineOffline?: boolean
  retryStatusCodes?: number[]
  /** Operation context for responses without an API error message. */
  errorPrefix?: string
  /** Decode a successful non-JSON response with the same authentication and failure handling. */
  decodeBody?: (text: string, response: Response) => unknown
}

function errorEnvelope(data: unknown): { message?: string; code?: string; reason?: string } {
  // Some gateways omit the JSON content type. Preserve their message, while
  // callers can still inspect the response headers before acting on an error code.
  if (typeof data === "string") {
    try { data = JSON.parse(data) }
    catch { return {} }
  }
  if (!data || typeof data !== "object") return {}
  const value = data as { message?: unknown; error?: unknown }
  const nested = value.error && typeof value.error === "object" ? value.error as { message?: unknown; code?: unknown; reason?: unknown } : undefined
  const message = value.message ?? (typeof value.error === "string" ? value.error : nested?.message)
  return {
    ...(typeof message === "string" ? { message } : {}),
    ...(typeof nested?.code === "string" ? { code: nested.code } : {}),
    ...(typeof nested?.reason === "string" ? { reason: nested.reason } : {}),
  }
}

/** Shared JSON API transport for Web, Electron, daemon, and the MCP gateway. */
export async function apiRequest<T>(url: string, options: ApiRequestOptions = {}): Promise<T> {
  const requestStack = new Error().stack
  const method = (options.method ?? "GET").toUpperCase()
  const read = ["GET", "HEAD"].includes(method)
  const idempotent = options.idempotent ?? read
  // Backend RPCs and peer negotiation may take 60 seconds. Their transport
  // deadline leaves room for the server's structured timeout response. Retry
  // eligibility does not change the operation's timeout budget.
  const timeout = options.timeoutMs ?? (read ? 15_000 : 105_000)
  const totalTimeout = options.totalTimeoutMs ?? (read ? 45_000 : 105_000)
  const path = new URL(url).pathname
  const started = performance.now()
  const startSuspendEpoch = options.suspendEpoch?.()
  let phase: "fetch" | "response_body" = "fetch"
  let status: number | undefined
  let requestId: string | undefined
  let admissionError: unknown
  const details = () => {
    const spannedSuspend = startSuspendEpoch !== undefined && options.suspendEpoch!() !== startSuspendEpoch
    return {
      method, path, body: options.json, signal: options.signal, transport: options.transport,
      elapsedMs: performance.now() - started, phase,
      ...(status === undefined ? {} : { status }),
      ...(requestId ? { requestId } : {}),
      ...(spannedSuspend ? { spannedSuspend: true } : {}),
    }
  }
  try {
    return await ky(url, {
      method, json: options.json, headers: options.headers,
      credentials: options.credentials, redirect: options.redirect,
      signal: options.signal,
      fetch: options.beforeFetch ? (input, init) => {
        try { options.beforeFetch!() }
        catch (error) { admissionError = error; throw error }
        return options.fetch ? options.fetch(input, init) : globalThis.fetch(input, init)
      } : options.fetch,
      timeout, totalTimeout,
      retry: options.retryMachineOffline ? {
        // Give the daemon's 500 ms reconnect and route claim time to finish.
        // Keep the same request bytes, admission check and total deadline.
        limit: 1,
        methods: [method.toLowerCase()],
        delay: () => 1_000,
        shouldRetry: ({ error }) => error instanceof HTTPError && error.response.status === 503
          && errorEnvelope(error.data).code === "machine_offline",
      } : {
        limit: idempotent ? 2 : 0,
        methods: [method.toLowerCase()],
        statusCodes: options.retryStatusCodes ?? [...API_RETRY_STATUS_CODES],
        retryOnTimeout: true,
      },
      parseJson: (text, { response }) => {
        if (response.status === 204 || method === "HEAD") return undefined
        if (response.ok && options.decodeBody) return options.decodeBody(text, response)
        return JSON.parse(text)
      },
      hooks: {
        beforeRetry: [() => { phase = "fetch"; status = undefined; requestId = undefined }],
        afterResponse: [({ response }) => {
          phase = "response_body"
          status = response.status
          requestId = response.headers.get("x-request-id") ?? undefined
        }],
      },
    }).json<T>()
  } catch (error) {
    if (admissionError !== undefined) throw admissionError
    if (error instanceof HTTPError) {
      const response = error.response
      requestId = response.headers.get("x-request-id") ?? requestId
      const envelope = errorEnvelope(error.data)
      const message = envelope.message || (options.errorPrefix ? `${options.errorPrefix} (${response.status})` : response.statusText || `HTTP ${response.status}`)
      throw attachRequestStack(new HttpError(response.status, message,
        isDesktopErrorReason(envelope.reason) ? envelope.reason : undefined, envelope.code,
        requestDiagnostics(undefined, { ...details(), kind: "http", phase: "response_body", status: response.status }),
        { cause: error, response }), requestStack)
    }
    // Ky's network/timeout messages include the full URL. Keep the original
    // network cause and expose a URL-free timeout message across IPC/reporting.
    const cause = error instanceof NetworkError ? error.cause : error
    const message = error instanceof TimeoutError ? "The request timed out" : cause instanceof Error ? cause.message : "API request failed"
    throw attachRequestStack(new CentralRequestError(message, requestDiagnostics(cause, details()), { cause }), requestStack)
  }
}
