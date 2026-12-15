const MAX_ERROR_LENGTH = 200
const HTTP_STATUS_PREFIX = /^\s*([456]\d{2})(?:\s|$)/u
const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>)]+/giu

function stripUrlDetails(raw: string): string {
  try {
    const parsed = new URL(raw)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return raw.split(/[?#]/u, 1)[0]!
  }
}

/**
 * Strip signed download URLs, query tokens, HTML error bodies, and HTTP headers
 * from updater failures before logging, persisting in UI state, or crossing IPC.
 */
export function formatUpdateErrorMessage(error: unknown): string {
  const statusCode = error && typeof error === "object" && "statusCode" in error
    && typeof (error as { statusCode?: unknown }).statusCode === "number"
    && Number.isInteger((error as { statusCode: number }).statusCode)
    && (error as { statusCode: number }).statusCode >= 400
    && (error as { statusCode: number }).statusCode < 700
    ? (error as { statusCode: number }).statusCode
    : undefined
  const raw = error instanceof Error ? error.message : String(error)
  const httpStatus = statusCode ?? (() => {
    const match = HTTP_STATUS_PREFIX.exec(raw)
    return match && (/\bmethod:\s*[A-Z]+\s+url:/iu.test(raw) || /\bHeaders:\s*\{/u.test(raw) || /\bData:\s*/u.test(raw))
      ? Number(match[1])
      : undefined
  })()
  if (httpStatus !== undefined) return `Update server returned HTTP ${httpStatus}`
  const trimmed = raw
    .split(/\r?\n\s*(?:Data|Headers):/iu, 1)[0]!
    .replace(URL_PATTERN, match => stripUrlDetails(match))
    .replace(/\s+/gu, " ")
    .trim()
  if (!trimmed) return "Application update failed"
  return trimmed.length > MAX_ERROR_LENGTH ? `${trimmed.slice(0, MAX_ERROR_LENGTH - 1)}…` : trimmed
}

export function sanitizeUpdateError(error: unknown): Error {
  return new Error(formatUpdateErrorMessage(error))
}
