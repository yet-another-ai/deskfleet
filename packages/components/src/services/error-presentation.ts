import type { RelayDeniedReason } from "@deskfleet/client/relay"
import { extractErrorDataDetail, formatErrorMessage, redactSensitiveErrorText, redactSensitiveValue } from "@deskfleet/protocol/error-message"

export type ErrorKind = "generic" | "network" | "unauthorized" | "forbidden" | "notFound" | "rateLimited" | "server" | "machineOffline" | RelayDeniedReason
export interface ErrorPresentation {
  kind: ErrorKind
  detail?: string
  billing: boolean
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function unwrapError(error: unknown, depth = 0): unknown {
  if (depth < 3 && isObjectRecord(error) && "error" in error && (isObjectRecord(error.error) || error.error instanceof Error)) {
    return unwrapError(error.error, depth + 1)
  }
  return error
}

function errorDetail(error: unknown): string | undefined {
  if (error == null) return undefined
  if (typeof error === "string") return redactSensitiveErrorText(error.trim()) || undefined
  const target = unwrapError(error)
  if (target instanceof Error) return redactSensitiveErrorText(formatErrorMessage(target).trim()) || undefined
  if (isObjectRecord(target)) {
    if (typeof target.message === "string") {
      return redactSensitiveErrorText(formatErrorMessage(target).trim()) || undefined
    }
    if ("data" in target) {
      const detail = extractErrorDataDetail(target.data)
      if (detail) return redactSensitiveErrorText(detail)
    }
  }
  try { return redactSensitiveErrorText(JSON.stringify(redactSensitiveValue(target), null, 2)) }
  catch { return redactSensitiveErrorText(String(target)) }
}

function relayReason(value: unknown): RelayDeniedReason | undefined {
  return value === "free_plan" || value === "turn_quota_exhausted" || value === "metering_unavailable" ? value : undefined
}

/** Keep presentation separate from the error itself, including codes retained across host bridges. */
export function errorPresentation(error: unknown, relayDeniedReason?: RelayDeniedReason): ErrorPresentation {
  const target = unwrapError(error)
  const fields = typeof target === "object" && target !== null ? target as { code?: unknown; status?: unknown; relayDeniedReason?: unknown } : undefined
  const relay = relayDeniedReason ?? relayReason(fields?.relayDeniedReason) ?? relayReason(fields?.code)
  const detail = errorDetail(error)
  let kind: ErrorKind = relay ?? "generic"
  if (!relay) {
    if (fields?.code === "machine_offline") kind = "machineOffline"
    else if (fields?.status === 401 || fields?.code === "unauthorized") kind = "unauthorized"
    else if (fields?.status === 403 || fields?.code === "forbidden") kind = "forbidden"
    else if (fields?.status === 404 || fields?.code === "not_found") kind = "notFound"
    else if (fields?.status === 429) kind = "rateLimited"
    else if (typeof fields?.status === "number" && fields.status >= 500) kind = "server"
    else if (detail && ["Failed to fetch", "fetch failed", "NetworkError when attempting to fetch resource.", "Load failed"].includes(detail)) kind = "network"
  }
  return { kind, detail, billing: relay === "free_plan" || relay === "turn_quota_exhausted" }
}
