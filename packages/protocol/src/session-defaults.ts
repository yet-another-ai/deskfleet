import { validateProviderId } from "./provider.ts"

export type SessionToolApprovalDefault = "manual" | "auto"

export interface SessionModelDefault {
  provider: string
  model?: string
  reasoningEffort?: string
}

export interface SessionPermissionModeDefault {
  provider: string
  mode: string
}

export interface SessionDefaults {
  coordinator?: SessionModelDefault
  executor?: SessionModelDefault
  permissionMode?: SessionPermissionModeDefault
  toolApproval?: SessionToolApprovalDefault
}

export type SessionDefaultsCategory = "coordinator" | "executor" | "permissionMode" | "toolApproval"

export interface SessionDefaultsValidation {
  coordinator: boolean
  executor: boolean
  permissionMode: boolean
  toolApproval: boolean
  reasons?: Partial<Record<SessionDefaultsCategory, string>>
}

export interface SessionDefaultsSnapshot {
  defaults: SessionDefaults
  validation: SessionDefaultsValidation
}

/** Partial update: omitted keys keep their stored value; null clears that category back to unconfigured. */
export interface SessionDefaultsUpdate {
  coordinator?: SessionModelDefault | null
  executor?: SessionModelDefault | null
  permissionMode?: SessionPermissionModeDefault | null
  toolApproval?: SessionToolApprovalDefault | null
  /** Mandatory explicit confirmation required when setting toolApproval to "auto". */
  confirmAutoApprove?: boolean
}

export interface SessionCoordinatorOptionsParams {
  provider: string
  model?: string
}

export interface StoredSessionDefaultsResult {
  defaults: SessionDefaults
  invalidReasons: Partial<Record<SessionDefaultsCategory, string>>
}

const UPDATE_KEYS = new Set(["coordinator", "executor", "permissionMode", "toolApproval", "confirmAutoApprove"])
const MODEL_KEYS = new Set(["provider", "model", "reasoningEffort"])
const MODE_KEYS = new Set(["provider", "mode"])
const OPTIONS_KEYS = new Set(["provider", "model"])

function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Expected ${label}`)
  return value as Record<string, unknown>
}

function validateOptionValue(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256 || /[\x00-\x1f]/u.test(value)) {
    throw new Error(`Invalid ${label}`)
  }
  return value
}

function parseModelDefault(value: unknown, label: string): SessionModelDefault {
  const input = plainObject(value, label)
  for (const key of Object.keys(input)) {
    if (!MODEL_KEYS.has(key)) throw new Error(`Unknown field in ${label}: ${key}`)
  }
  validateProviderId(input.provider)
  const result: SessionModelDefault = { provider: input.provider }
  if (input.model !== undefined) result.model = validateOptionValue(input.model, `${label} model`)
  if (input.reasoningEffort !== undefined) {
    result.reasoningEffort = validateOptionValue(input.reasoningEffort, `${label} reasoningEffort`)
  }
  return result
}

function parsePermissionModeDefault(value: unknown): SessionPermissionModeDefault {
  const input = plainObject(value, "permission mode default")
  for (const key of Object.keys(input)) {
    if (!MODE_KEYS.has(key)) throw new Error(`Unknown field in permission mode default: ${key}`)
  }
  validateProviderId(input.provider)
  const mode = validateOptionValue(input.mode, "permission mode")
  return { provider: input.provider, mode }
}

function parseToolApprovalDefault(value: unknown): SessionToolApprovalDefault {
  if (value !== "manual" && value !== "auto") {
    throw new Error("Tool approval default must be 'manual' or 'auto'")
  }
  return value
}

export function emptySessionDefaultsSnapshot(): SessionDefaultsSnapshot {
  return {
    defaults: {},
    validation: { coordinator: true, executor: true, permissionMode: true, toolApproval: true },
  }
}

export function parseSessionDefaultsUpdate(value: unknown): SessionDefaultsUpdate {
  const input = plainObject(value, "session defaults update")
  for (const key of Object.keys(input)) {
    if (!UPDATE_KEYS.has(key)) throw new Error(`Unknown session defaults field: ${key}`)
  }
  if (input.confirmAutoApprove !== undefined && typeof input.confirmAutoApprove !== "boolean") {
    throw new Error("Invalid auto-approval confirmation flag")
  }
  const update: SessionDefaultsUpdate = {}
  if (Object.hasOwn(input, "coordinator") && input.coordinator !== undefined) {
    update.coordinator = input.coordinator === null ? null : parseModelDefault(input.coordinator, "coordinator default")
  }
  if (Object.hasOwn(input, "executor") && input.executor !== undefined) {
    update.executor = input.executor === null ? null : parseModelDefault(input.executor, "executor default")
  }
  if (Object.hasOwn(input, "permissionMode") && input.permissionMode !== undefined) {
    update.permissionMode = input.permissionMode === null ? null : parsePermissionModeDefault(input.permissionMode)
  }
  if (Object.hasOwn(input, "toolApproval") && input.toolApproval !== undefined) {
    update.toolApproval = input.toolApproval === null ? null : parseToolApprovalDefault(input.toolApproval)
  }
  if (input.confirmAutoApprove !== undefined) update.confirmAutoApprove = input.confirmAutoApprove
  if (update.toolApproval === "auto" && update.confirmAutoApprove !== true) {
    throw new Error("Explicit confirmation is required to enable default automatic tool approval")
  }
  if (
    update.coordinator === undefined
    && update.executor === undefined
    && update.permissionMode === undefined
    && update.toolApproval === undefined
  ) {
    throw new Error("Provide at least one session default category to update")
  }
  return update
}

export function parseCoordinatorOptionsParams(value: unknown): SessionCoordinatorOptionsParams {
  const input = plainObject(value, "coordinator options parameters")
  for (const key of Object.keys(input)) {
    if (!OPTIONS_KEYS.has(key)) throw new Error(`Unknown coordinator options parameter: ${key}`)
  }
  validateProviderId(input.provider)
  return {
    provider: input.provider,
    ...(input.model !== undefined ? { model: validateOptionValue(input.model, "coordinator model") } : {}),
  }
}

/**
 * Fail-closed parser for persisted user session defaults.
 * Any corrupted execution/permission/approval entry is dropped and forces toolApproval back to manual.
 */
export function parseStoredSessionDefaults(value: unknown): StoredSessionDefaultsResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      defaults: {},
      invalidReasons: {
        coordinator: "Stored session defaults are malformed",
        executor: "Stored session defaults are malformed",
        permissionMode: "Stored session defaults are malformed",
        toolApproval: "Stored session defaults are malformed; fell back to manual confirmation",
      },
    }
  }
  const input = value as Record<string, unknown>
  const defaults: SessionDefaults = {}
  const invalidReasons: Partial<Record<SessionDefaultsCategory, string>> = {}

  if (input.coordinator !== undefined) {
    try { defaults.coordinator = parseModelDefault(input.coordinator, "coordinator default") }
    catch (error) { invalidReasons.coordinator = error instanceof Error ? error.message : String(error) }
  }
  if (input.executor !== undefined) {
    try { defaults.executor = parseModelDefault(input.executor, "executor default") }
    catch (error) { invalidReasons.executor = error instanceof Error ? error.message : String(error) }
  }
  if (input.permissionMode !== undefined) {
    try { defaults.permissionMode = parsePermissionModeDefault(input.permissionMode) }
    catch (error) { invalidReasons.permissionMode = error instanceof Error ? error.message : String(error) }
  }
  if (input.toolApproval !== undefined) {
    try { defaults.toolApproval = parseToolApprovalDefault(input.toolApproval) }
    catch (error) { invalidReasons.toolApproval = error instanceof Error ? error.message : String(error) }
  }

  // Fail closed: corrupted execution or permission-mode config must never keep automatic tool approval active.
  if ((invalidReasons.executor || invalidReasons.permissionMode) && defaults.toolApproval === "auto") {
    delete defaults.toolApproval
    invalidReasons.toolApproval = "Automatic tool approval was disabled because stored execution or permission defaults are invalid"
  }

  return { defaults, invalidReasons }
}
