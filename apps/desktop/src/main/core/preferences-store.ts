import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DEFAULT_APPEARANCE_SETTINGS, validateAppearanceSettings, type AppearanceSettings } from "@deskfleet/client/appearance"
import { ONBOARDING_PERMISSIONS, type OnboardingStep } from "@deskfleet/client/onboarding"
import { validateNotificationSettings, type KeepAwakeState, type NotificationSettings } from "@deskfleet/client/settings"
import { keepAwakeStateSchema } from "@deskfleet/protocol/settings-catalog"

export const DESKTOP_PREFERENCES_FILE = "preferences.json"

export interface WindowPosition { x: number; y: number }
export interface UpdatePreferences { enabled: boolean; pauseOnMetered: boolean; installOnQuit: boolean }

export interface DesktopPreferenceValues {
  keepAwake: KeepAwakeState
  privacyScreen: { enabled: boolean }
  localAgent: { enabled: boolean }
  notifications: NotificationSettings
  appearance: AppearanceSettings
  updates: UpdatePreferences
  onboarding: Record<string, unknown> | undefined
  linuxKeyring: { useSystemKeyring: boolean }
  "miniWindows.remoteControl": WindowPosition | undefined
  "miniWindows.transfer": WindowPosition | undefined
}
export type DesktopPreferenceKey = keyof DesktopPreferenceValues

/** Raised when preferences.json contains malformed JSON or a non-object root value. */
export class InvalidDesktopPreferencesError extends SyntaxError {
  constructor(message = "Invalid desktop preferences document") { super(message); this.name = "InvalidDesktopPreferencesError" }
}

interface SectionSpec<T> {
  readonly path: readonly [string] | readonly [string, string]
  readonly legacy: string
  readonly defaultValue: () => T
  readonly parse: (raw: unknown) => T
  readonly fromLegacy?: (raw: unknown) => unknown
  readonly fallbackOnCorrupt?: boolean
}

const VALID_ONBOARDING_STEPS: readonly string[] = ["server", "account", "machineControl", ...ONBOARDING_PERMISSIONS, "complete"]
const isNotFound = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT"
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value)

const boolObject = <K extends string>(field: K, message: string) => (raw: unknown): Record<K, boolean> => {
  if (!isRecord(raw) || typeof raw[field] !== "boolean") throw new Error(message)
  return { [field]: raw[field] } as Record<K, boolean>
}

function parseKeepAwake(raw: unknown): KeepAwakeState {
  const parsed = keepAwakeStateSchema.safeParse(raw)
  if (parsed.success) return parsed.data
  // Legacy single toggle (from keep-awake.json or an earlier preferences.json)
  // migrates with both modes matching its saved value so display wake does not regress.
  if (isRecord(raw) && "enabled" in raw && typeof raw.enabled === "boolean") {
    return { agent: raw.enabled, remoteControl: raw.enabled }
  }
  throw new Error("Invalid Keep Awake settings")
}

function parseUpdates(raw: unknown): UpdatePreferences {
  if (!isRecord(raw) || typeof raw.enabled !== "boolean") throw new Error("Invalid automatic update settings")
  const pauseOnMetered = "pauseOnMetered" in raw ? raw.pauseOnMetered : true
  const installOnQuit = "installOnQuit" in raw ? raw.installOnQuit : true
  if (typeof pauseOnMetered !== "boolean" || typeof installOnQuit !== "boolean") throw new Error("Invalid automatic update settings")
  return { enabled: raw.enabled, pauseOnMetered, installOnQuit }
}

function parseOnboarding(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw) || typeof raw.step !== "string" || !VALID_ONBOARDING_STEPS.includes(raw.step)) {
    throw new Error("Invalid welcome setup progress")
  }
  if (!("flow" in raw)) return { ...raw }
  const step = raw.step as OnboardingStep | "server"
  const resume = raw.resumePermission
  const validResume = resume === undefined || resume === "complete" || (typeof resume === "string" && (ONBOARDING_PERMISSIONS as readonly string[]).includes(resume))
  if (raw.flow !== "machine-control" || step === "server" || (resume !== undefined && step !== "account" && step !== "machineControl") || !validResume) {
    throw new Error("Invalid welcome setup progress")
  }
  return { ...raw }
}

function parseWindowPosition(raw: unknown): WindowPosition {
  if (!isRecord(raw) || typeof raw.x !== "number" || !Number.isFinite(raw.x) || typeof raw.y !== "number" || !Number.isFinite(raw.y)) {
    throw new Error("Invalid mini window position")
  }
  return { x: raw.x, y: raw.y }
}

const SECTIONS: { [K in DesktopPreferenceKey]: SectionSpec<DesktopPreferenceValues[K]> } = {
  keepAwake: { path: ["keepAwake"], legacy: "keep-awake.json", defaultValue: () => ({ agent: false, remoteControl: false }), parse: parseKeepAwake },
  privacyScreen: { path: ["privacyScreen"], legacy: "privacy-screen.json", defaultValue: () => ({ enabled: false }), parse: boolObject("enabled", "Invalid privacy screen settings") },
  localAgent: {
    path: ["localAgent"], legacy: "settings.json", defaultValue: () => ({ enabled: true }),
    fromLegacy: raw => isRecord(raw) && "localAgentEnabled" in raw ? { enabled: raw.localAgentEnabled } : raw,
    parse: boolObject("enabled", "Invalid desktop settings"),
  },
  notifications: { path: ["notifications"], legacy: "notifications.json", defaultValue: () => ({ enabled: true, taskCompleted: true, taskNeedsInput: true }), parse: validateNotificationSettings },
  appearance: { path: ["appearance"], legacy: "appearance.json", defaultValue: () => validateAppearanceSettings(DEFAULT_APPEARANCE_SETTINGS), parse: validateAppearanceSettings, fallbackOnCorrupt: true },
  updates: { path: ["updates"], legacy: "updates.json", defaultValue: () => ({ enabled: true, pauseOnMetered: true, installOnQuit: true }), parse: parseUpdates },
  onboarding: { path: ["onboarding"], legacy: "onboarding.json", defaultValue: () => undefined, parse: parseOnboarding },
  linuxKeyring: { path: ["linuxKeyring"], legacy: "linux-keyring.json", defaultValue: () => ({ useSystemKeyring: true }), parse: boolObject("useSystemKeyring", "Invalid Linux keyring settings") },
  "miniWindows.remoteControl": { path: ["miniWindows", "remoteControl"], legacy: "remote-control-mini-window.json", defaultValue: () => undefined, parse: parseWindowPosition, fallbackOnCorrupt: true },
  "miniWindows.transfer": { path: ["miniWindows", "transfer"], legacy: "transfer-mini-window.json", defaultValue: () => undefined, parse: parseWindowPosition, fallbackOnCorrupt: true },
}
const SECTION_KEYS = Object.keys(SECTIONS) as DesktopPreferenceKey[]

function readJson(path: string): { exists: true; value: unknown } | { exists: false } {
  try { return { exists: true, value: JSON.parse(readFileSync(path, "utf8")) } }
  catch (error) { if (isNotFound(error)) return { exists: false }; throw error }
}

function getAt(doc: Record<string, unknown>, path: SectionSpec<unknown>["path"]): { found: true; value: unknown } | { found: false } {
  const container = path.length === 1 ? doc : doc[path[0]]
  const key = path[path.length - 1]!
  return isRecord(container) && key in container && container[key] !== undefined ? { found: true, value: container[key] } : { found: false }
}

function setAt(doc: Record<string, unknown>, path: SectionSpec<unknown>["path"], value: unknown): void {
  if (path.length === 1) { doc[path[0]] = value; return }
  const existing = doc[path[0]]
  doc[path[0]] = { ...(isRecord(existing) ? existing : {}), [path[1]]: value }
}

/**
 * Unified atomic store for desktop preferences under `<userData>/preferences.json`.
 * Falls back to legacy per-feature JSON files on read and atomically merges them on
 * startup/write (mode `0600`) while retaining original legacy files untouched.
 */
export class DesktopPreferencesStore {
  readonly directory: string
  readonly path: string

  constructor(directory: string) {
    this.directory = directory
    this.path = join(directory, DESKTOP_PREFERENCES_FILE)
  }

  get<K extends DesktopPreferenceKey>(key: K): DesktopPreferenceValues[K] {
    const spec = SECTIONS[key]
    let raw: { found: true; value: unknown } | { found: false }
    try {
      const doc = this.#readDocument()
      raw = doc.exists ? getAt(doc.value, spec.path) : { found: false }
      if (!raw.found) {
        const legacy = readJson(join(this.directory, spec.legacy))
        if (legacy.exists) raw = { found: true, value: spec.fromLegacy ? spec.fromLegacy(legacy.value) : legacy.value }
      }
    } catch (error) {
      if (spec.fallbackOnCorrupt && error instanceof SyntaxError) return spec.defaultValue()
      throw error
    }
    if (!raw.found) return spec.defaultValue()
    try { return structuredClone(spec.parse(raw.value)) }
    catch (error) { if (spec.fallbackOnCorrupt) return spec.defaultValue(); throw error }
  }

  set<K extends DesktopPreferenceKey>(key: K, value: NonNullable<DesktopPreferenceValues[K]>): NonNullable<DesktopPreferenceValues[K]> {
    const spec = SECTIONS[key]
    const validated = spec.parse(value) as NonNullable<DesktopPreferenceValues[K]>
    let doc: Record<string, unknown>
    try {
      const existing = this.#readDocument()
      doc = existing.exists ? { ...existing.value } : {}
    } catch (error) {
      if (spec.fallbackOnCorrupt && error instanceof InvalidDesktopPreferencesError) doc = {}
      else throw error
    }
    this.#mergeLegacyInto(doc, key)
    setAt(doc, spec.path, validated)
    this.#writeAtomic(doc)
    return structuredClone(validated)
  }

  /** Migrates any valid legacy files whose sections are absent from preferences.json. */
  migrateLegacy(): boolean {
    const existing = this.#readDocument()
    const next: Record<string, unknown> = existing.exists ? { ...existing.value } : {}
    if (!this.#mergeLegacyInto(next)) return false
    this.#writeAtomic(next)
    return true
  }

  #readDocument(): { exists: true; value: Record<string, unknown> } | { exists: false } {
    let parsed: { exists: true; value: unknown } | { exists: false }
    try { parsed = readJson(this.path) }
    catch (error) { if (error instanceof SyntaxError) throw new InvalidDesktopPreferencesError(error.message); throw error }
    if (!parsed.exists) return parsed
    if (!isRecord(parsed.value)) throw new InvalidDesktopPreferencesError()
    return { exists: true, value: parsed.value }
  }

  #mergeLegacyInto(target: Record<string, unknown>, skipKey?: DesktopPreferenceKey): boolean {
    let changed = false
    for (const key of SECTION_KEYS) {
      if (key === skipKey) continue
      const spec = SECTIONS[key]
      if (getAt(target, spec.path).found) continue
      try {
        const legacy = readJson(join(this.directory, spec.legacy))
        if (!legacy.exists) continue
        const migrated = spec.parse(spec.fromLegacy ? spec.fromLegacy(legacy.value) : legacy.value)
        if (migrated !== undefined) { setAt(target, spec.path, migrated); changed = true }
      } catch { /* Skip unreadable or corrupt legacy files without touching them. */ }
    }
    return changed
  }

  #writeAtomic(document: Record<string, unknown>): void {
    mkdirSync(this.directory, { recursive: true })
    const temporary = `${this.path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(document, null, 2) + "\n", { mode: 0o600, flag: "wx" })
      renameSync(temporary, this.path)
    } finally { rmSync(temporary, { force: true }) }
  }
}
