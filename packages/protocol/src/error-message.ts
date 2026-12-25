function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const DETAIL_FIELDS = ["details", "detail", "message", "error", "reason"] as const
const SENSITIVE_KEY = /(?:^|[-_])(authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|token|secret|password|passwd|api[-_]?key|credential|private[-_]?key)$/iu

/** Extract a human-readable, display-safe diagnostic string from ACP / JSON-RPC `error.data`. */
export function extractErrorDataDetail(data: unknown, depth = 0): string | undefined {
  if (depth > 3 || data == null) return undefined
  if (typeof data === "string") {
    const trimmed = data.trim()
    return trimmed ? redactSensitiveErrorText(trimmed) : undefined
  }
  if (!isRecord(data)) return undefined
  for (const field of DETAIL_FIELDS) {
    const value = data[field]
    if (typeof value === "string" && value.trim()) return redactSensitiveErrorText(value.trim())
    if (isRecord(value)) {
      const nested = extractErrorDataDetail(value, depth + 1)
      if (nested) return nested
    }
  }
  return undefined
}

function combineErrorMessage(base: string | undefined, detail: string | undefined): string | undefined {
  const cleanBase = base?.trim() || undefined
  const cleanDetail = detail?.trim() || undefined
  if (!cleanBase) return cleanDetail
  if (!cleanDetail) return cleanBase
  if (cleanBase === cleanDetail || cleanBase.includes(cleanDetail)) return cleanBase
  if (cleanDetail.includes(cleanBase)) return cleanDetail
  return `${cleanBase}: ${cleanDetail}`
}

/**
 * Format an unknown thrown value into a concise diagnostic string, preserving
 * ACP / JSON-RPC `error.data` details on both `Error` subclasses and plain objects
 * without duplicating the base message.
 */
export function formatErrorMessage(error: unknown, depth = 0): string {
  if (error == null) return String(error)
  if (typeof error === "string") return redactSensitiveErrorText(error)
  if (error instanceof Error) {
    const data = "data" in error ? (error as { data?: unknown }).data : undefined
    const detail = extractErrorDataDetail(data)
    return redactSensitiveErrorText(combineErrorMessage(error.message, detail) ?? (error.message || String(error)))
  }
  if (isRecord(error) && depth < 3) {
    if ("error" in error && (isRecord(error.error) || error.error instanceof Error)) {
      return formatErrorMessage(error.error, depth + 1)
    }
    const base = typeof error.message === "string" ? error.message : undefined
    const detail = "data" in error
      ? extractErrorDataDetail(error.data)
      : (base ? undefined : extractErrorDataDetail(error))
    const combined = combineErrorMessage(base, detail)
    if (combined) return redactSensitiveErrorText(combined)
  }
  return redactSensitiveErrorText(String(error))
}

/** Redact credentials, tokens, and sensitive HTTP headers from diagnostic text. */
export function redactSensitiveErrorText(text: string): string {
  return text
    .replace(/(\b(?:authorization|proxy-authorization|x-api-key|api-key|cookie|set-cookie)\s*[:=]\s*)([^\r\n,;)]+)/giu, "$1[REDACTED]")
    .replace(/\b(Bearer)\s+(?!token\b|auth(?:entication|orization)?\b)[A-Za-z0-9._~+/=-]+/giu, "$1 [REDACTED]")
    .replace(/\b(Basic)\s+(?=[A-Za-z0-9+/=]{8,}(?:[^A-Za-z0-9+/=]|$))(?=[A-Za-z0-9+/=]*(?:[0-9+/=]|[a-z][A-Z]|[A-Z]{2}))[A-Za-z0-9+/=]+/gu, "$1 [REDACTED]")
    .replace(/([?&](?:access_token|token|api_key|apikey|key|secret)=)([^&\s#]+)/giu, "$1[REDACTED]")
    .replace(/(https?:\/\/)([^:@\s/]+:[^@\s/]+)@/giu, "$1[REDACTED]@")
}

/** Return a display-safe copy of an arbitrary value with sensitive keys and header values redacted. */
export function redactSensitiveValue(value: unknown, seen = new WeakSet<object>(), inHeaders = false): unknown {
  if (typeof value === "string") return inHeaders ? "[REDACTED]" : redactSensitiveErrorText(value)
  if (value === null || typeof value !== "object") return value
  if (seen.has(value)) return "[Circular]"
  seen.add(value)
  if (Array.isArray(value)) return value.map(item => redactSensitiveValue(item, seen, inHeaders))
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    const lower = key.toLowerCase()
    if (inHeaders || SENSITIVE_KEY.test(key)) {
      out[key] = "[REDACTED]"
    } else if (lower === "headers" && isRecord(entry)) {
      out[key] = redactSensitiveValue(entry, seen, true)
    } else {
      out[key] = redactSensitiveValue(entry, seen, false)
    }
  }
  return out
}
