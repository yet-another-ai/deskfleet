import { isAbsolute } from "pathe"
import { z } from "zod"
import { removableArtifactsSchema } from "./worktree-preferences.ts"

export const isAbsoluteHostPath = (value: string): boolean => !value.includes("\0") && isAbsolute(value)

const nullableAbsolutePath = (message: string) =>
  z.string({ error: message }).refine(isAbsoluteHostPath, { error: message }).nullable()

const boundedDays = (min: number, max: number) =>
  z.int({ error: `must be a whole number between ${min} and ${max}` })
    .min(min, { error: `must be a whole number between ${min} and ${max}` })
    .max(max, { error: `must be a whole number between ${min} and ${max}` })

/** Single source of truth for daemon host settings across types, defaults, validation, CLI, IPC, and UI. */
export const hostSettingsSchema = z.strictObject({
  remoteAgents: z.strictObject({
    allowRead: z.boolean().default(false).describe("Allow remote agents to read machine information.").meta({ localOnly: true }),
    allowOperate: z.boolean().default(false).describe("Allow remote agents to operate this machine.").meta({ localOnly: true }),
    allowSessions: z.boolean().default(false).describe("Allow remote agents to manage sessions.").meta({ localOnly: true }),
    allowWorkspaces: z.boolean().default(false).describe("Allow remote agents to manage workspaces.").meta({ localOnly: true }),
    allowPortForwarding: z.boolean().default(false).describe("Allow remote agents to forward ports.").meta({ localOnly: true }),
    allowSuperAgent: z.boolean().default(false).describe("Allow remote agents to use Super Agent.").meta({ localOnly: true }),
    allowLocalCrossWorkspace: z.boolean().default(false).describe("Allow local agents to delegate across workspaces.").meta({ localOnly: true }),
  }).prefault({}),
  worktrees: z.strictObject({
    branchNaming: z.enum(["semantic", "session"]).default("semantic").describe("Choose how generated worktree branches are named.").meta({ resettable: true, projectOverride: true }),
    cleanup: z.strictObject({
      archived: z.boolean().default(true).describe("Clean up generated worktrees on archive.").meta({ projectOverride: true }),
      merged: z.boolean().default(true).describe("Clean up merged worktrees.").meta({ projectOverride: true }),
      inactive: z.boolean().default(true).describe("Clean up inactive worktrees.").meta({ projectOverride: true }),
      inactiveDays: boundedDays(1, 3650).default(5).describe("Days without activity before cleanup.").meta({ attachedTo: "worktrees.cleanup.inactive", projectOverride: true }),
      settled: z.boolean().default(true).describe("Clean up worktrees after a completed turn.").meta({ advanced: true, projectOverride: true }),
      settledDays: boundedDays(0, 3650).default(6).describe("Days after completion before cleanup.").meta({ advanced: true, attachedTo: "worktrees.cleanup.settled", projectOverride: true }),
      unchanged: z.boolean().default(true).describe("Clean up unchanged worktrees.").meta({ advanced: true, projectOverride: true }),
      keepLocalChanges: z.enum(["uncommitted", "all", "none"]).default("uncommitted").describe("Choose which local changes prevent cleanup.").meta({ advanced: true }),
      removableArtifacts: removableArtifactsSchema.default([]).describe("Repository-relative artifact paths that may be deleted when archiving a protected worktree.").meta({ advanced: true, projectOverride: true }),
    }).prefault({}),
    root: nullableAbsolutePath("Worktree root must be an absolute directory path or null")
      .default(null).describe("Absolute directory for generated worktrees, or null for the host default.")
      .meta({ format: "directory", resettable: true }),
  }).prefault({}),
  terminal: z.strictObject({
    defaultShell: nullableAbsolutePath("Default shell must be an absolute executable path or null")
      .default(null).describe("Absolute path to the terminal shell, or null for the system default.")
      .meta({ format: "shell", resettable: true }),
  }).prefault({}),
})

export const worktreeRootFileSchema = z.strictObject({
  root: hostSettingsSchema.shape.worktrees.unwrap().shape.root.unwrap(),
})

export const terminalSettingsFileSchema = z.strictObject({
  defaultShell: hostSettingsSchema.shape.terminal.unwrap().shape.defaultShell.unwrap(),
})

export const hostShellOptionSchema = z.strictObject({
  path: z.string(),
  label: z.string(),
})

export const hostSettingsContextSchema = z.strictObject({
  defaultWorktreeRoot: z.string(),
  systemDefaultShell: z.string().nullable(),
  availableShells: z.array(hostShellOptionSchema),
})

export const hostSettingsSnapshotSchema = z.strictObject({
  values: hostSettingsSchema,
  context: hostSettingsContextSchema,
})

export type HostSettings = z.infer<typeof hostSettingsSchema>
export type TerminalHostSettings = HostSettings["terminal"]
export type HostShellOption = z.infer<typeof hostShellOptionSchema>
export type HostSettingsContext = z.infer<typeof hostSettingsContextSchema>
export type HostSettingsSnapshot = z.infer<typeof hostSettingsSnapshotSchema>
export type HostSettingSection = keyof HostSettings

type LeafEntries<T, Prefix extends string = ""> = {
  [K in keyof T & string]: NonNullable<T[K]> extends readonly unknown[]
    ? [key: `${Prefix}${K}`, value: T[K]]
    : NonNullable<T[K]> extends Record<string, unknown>
      ? LeafEntries<NonNullable<T[K]>, `${Prefix}${K}.`>
      : [key: `${Prefix}${K}`, value: T[K]]
}[keyof T & string]

type SectionPaths<T, Prefix extends string = ""> = {
  [K in keyof T & string]: NonNullable<T[K]> extends readonly unknown[]
    ? never
    : NonNullable<T[K]> extends Record<string, unknown>
      ? `${Prefix}${K}` | SectionPaths<NonNullable<T[K]>, `${Prefix}${K}.`>
      : never
}[keyof T & string]

export type HostSettingKey = LeafEntries<HostSettings>[0]
export type HostSettingValueMap = { [E in LeafEntries<HostSettings> as E[0]]: E[1] }
export type HostSettingsPatch = { [K in HostSettingKey]?: HostSettingValueMap[K] }
export type HostSettingsSectionKey = SectionPaths<HostSettings>

type JsonField = {
  description?: string
  cliWritable?: boolean
  projectOverride?: boolean
  type?: string | string[]
  enum?: string[]
  minimum?: number
  maximum?: number
  default?: unknown
  format?: "directory" | "shell"
  localOnly?: boolean
  advanced?: boolean
  attachedTo?: HostSettingKey
  resettable?: boolean
  properties?: Record<string, JsonField>
}

function walkSchema() {
  const json = z.toJSONSchema(hostSettingsSchema) as JsonField
  const sections: HostSettingsSectionKey[] = []
  const fields: Array<{
    key: HostSettingKey
    scope: "host"
    description: string
    cliWritable: boolean
    remoteWritable: false
    projectOverride: boolean
    section: HostSettingSection
    kind: "boolean" | "enum" | "integer" | "directory" | "shell" | "string-list"
    defaultValue: unknown
    options?: readonly string[]
    min?: number
    max?: number
    localOnly: boolean
    advanced: boolean
    attachedTo?: HostSettingKey
    resettable: boolean
  }> = []

  const visitJson = (node: JsonField, prefix: string[]): void => {
    if (node.properties) {
      if (prefix.length > 0) sections.push(prefix.join(".") as HostSettingsSectionKey)
      for (const [name, child] of Object.entries(node.properties)) visitJson(child, [...prefix, name])
      return
    }
    const key = prefix.join(".") as HostSettingKey
    const kind = node.format
      ?? (node.enum ? "enum" : node.type === "boolean" ? "boolean" : node.type === "array" ? "string-list" : "integer")
    if (!node.description) throw new Error(`Missing setting description: ${key}`)
    fields.push({
      scope: "host",
      description: node.description,
      cliWritable: node.cliWritable !== false,
      remoteWritable: false,
      projectOverride: node.projectOverride === true,
      key,
      section: prefix[0] as HostSettingSection,
      kind,
      defaultValue: node.default,
      ...(node.enum ? { options: node.enum } : {}),
      ...(node.minimum !== undefined ? { min: node.minimum } : {}),
      ...(node.maximum !== undefined ? { max: node.maximum } : {}),
      localOnly: node.localOnly === true,
      advanced: node.advanced === true,
      ...(node.attachedTo ? { attachedTo: node.attachedTo } : {}),
      resettable: node.resettable === true,
    })
  }
  visitJson(json, [])

  const leafSchemas: Record<string, z.ZodType> = {}
  const visitZod = (node: z.ZodType, prefix: string[]): void => {
    let inner = node
    while (inner instanceof z.ZodDefault || inner instanceof z.ZodPrefault) inner = inner.unwrap() as z.ZodType
    if (inner instanceof z.ZodObject) {
      for (const [name, child] of Object.entries(inner.shape as Record<string, z.ZodType>)) visitZod(child, [...prefix, name])
      return
    }
    leafSchemas[prefix.join(".")] = inner
  }
  visitZod(hostSettingsSchema, [])

  return { fields: fields as readonly (typeof fields)[number][], sections: sections as readonly HostSettingsSectionKey[], leafSchemas }
}

const walked = walkSchema()
export const HOST_SETTING_DEFINITIONS = walked.fields
export const HOST_SETTINGS_SECTION_KEYS = walked.sections
export type HostSettingDefinition = (typeof HOST_SETTING_DEFINITIONS)[number]
export const HOST_SETTING_BY_KEY = Object.fromEntries(
  HOST_SETTING_DEFINITIONS.map(field => [field.key, field]),
) as Record<HostSettingKey, HostSettingDefinition>
export const PROJECT_OVERRIDE_SETTING_KEYS = HOST_SETTING_DEFINITIONS
  .filter(field => field.projectOverride)
  .map(field => field.key) as readonly HostSettingKey[]
export const hostSettingsPatchSchema = z.strictObject(walked.leafSchemas).partial()

export function defaultHostSettings(): HostSettings {
  return hostSettingsSchema.parse({})
}

export function isHostSettingKey(value: string): value is HostSettingKey {
  return Object.hasOwn(HOST_SETTING_BY_KEY, value)
}

export function isHostSettingsSectionKey(value: string): value is HostSettingsSectionKey {
  return (HOST_SETTINGS_SECTION_KEYS as readonly string[]).includes(value)
}

export function hostSettingKeysInSection(sectionKey: HostSettingsSectionKey): HostSettingKey[] {
  const prefix = `${sectionKey}.`
  return HOST_SETTING_DEFINITIONS.filter(field => field.key.startsWith(prefix)).map(field => field.key)
}

function assignPath(target: Record<string, unknown>, segments: readonly string[], value: unknown): void {
  let cursor = target
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!
    const next = cursor[segment]
    if (!next || typeof next !== "object" || Array.isArray(next)) cursor[segment] = {}
    cursor = cursor[segment] as Record<string, unknown>
  }
  cursor[segments[segments.length - 1]!] = value
}

export function getHostSettingValue<K extends HostSettingKey>(settings: HostSettings, key: K): HostSettingValueMap[K] {
  let current: unknown = settings
  for (const segment of key.split(".")) current = (current as Record<string, unknown>)[segment]
  return current as HostSettingValueMap[K]
}

export function getHostSettingsSection(settings: HostSettings, sectionKey: HostSettingsSectionKey): unknown {
  let current: unknown = settings
  for (const segment of sectionKey.split(".")) current = (current as Record<string, unknown>)[segment]
  return structuredClone(current)
}

export function validateHostSettingValue<K extends HostSettingKey>(key: K, value: unknown): HostSettingValueMap[K] {
  const result = walked.leafSchemas[key]!.safeParse(value)
  if (!result.success) throw new Error(result.error.issues[0]?.message ?? `Invalid value for ${key}`)
  return result.data as HostSettingValueMap[K]
}

export function validateHostSettingsPatch(value: unknown): HostSettingsPatch {
  const result = hostSettingsPatchSchema.safeParse(value)
  if (!result.success) throw new Error(result.error.issues[0]?.message ?? "Invalid host settings patch")
  return result.data as HostSettingsPatch
}

export function applyHostSettingsPatch(settings: HostSettings, patch: HostSettingsPatch): HostSettings {
  const validated = validateHostSettingsPatch(patch)
  const next = structuredClone(settings)
  for (const [key, value] of Object.entries(validated)) {
    assignPath(next as unknown as Record<string, unknown>, key.split("."), value)
  }
  return hostSettingsSchema.parse(next)
}

export function parseHostSettingCliValue<K extends HostSettingKey>(key: K, raw: string): HostSettingValueMap[K] {
  const { kind } = HOST_SETTING_BY_KEY[key]
  if (kind === "boolean") {
    if (raw === "true" || raw === "false") return (raw === "true") as HostSettingValueMap[K]
    throw new Error(`Invalid value for ${key}: expected true or false`)
  }
  if (kind === "integer") {
    if (!/^\d+$/u.test(raw)) throw new Error(`Invalid value for ${key}: expected a whole number`)
    return validateHostSettingValue(key, Number(raw))
  }
  if (kind === "string-list") {
    const trimmed = raw.trim()
    if (trimmed === "") return validateHostSettingValue(key, [])
    if (trimmed.startsWith("[")) {
      let parsed: unknown
      try { parsed = JSON.parse(trimmed) }
      catch { throw new Error(`Invalid value for ${key}: expected a JSON string array or comma-separated paths`) }
      return validateHostSettingValue(key, parsed)
    }
    return validateHostSettingValue(key, raw.split(",").map(item => item.trim()))
  }
  if ((kind === "directory" || kind === "shell") && raw === "null") {
    throw new Error(`Use 'deskfleet-daemon settings reset ${key}' to restore the default`)
  }
  return validateHostSettingValue(key, raw)
}

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"])

function parseConfigObject(value: unknown, projectOnly: boolean): HostSettingsPatch {
  const label = projectOnly ? "project config" : "host config"
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}: expected a JSON object`)
  const flat: Record<string, unknown> = {}
  const visit = (node: Record<string, unknown>, prefix: string): void => {
    for (const [segment, child] of Object.entries(node)) {
      if (FORBIDDEN_OBJECT_KEYS.has(segment)) throw new Error(`Forbidden key "${segment}" in ${label}`)
      const path = prefix ? `${prefix}.${segment}` : segment
      if (isHostSettingKey(path)) {
        if (projectOnly && !HOST_SETTING_BY_KEY[path].projectOverride) {
          throw new Error(`Setting "${path}" cannot be overridden by project config`)
        }
        flat[path] = child
      } else if (isHostSettingsSectionKey(path)) {
        if (!child || typeof child !== "object" || Array.isArray(child)) throw new Error(`Invalid section "${path}" in ${label}: expected an object`)
        visit(child as Record<string, unknown>, path)
      } else {
        throw new Error(`Unknown setting key in ${label}: ${path}`)
      }
    }
  }
  visit(value as Record<string, unknown>, "")
  return validateHostSettingsPatch(flat)
}

export const parseHostSettingsConfigFile = (value: unknown): HostSettingsPatch => parseConfigObject(value, false)
export const validateProjectConfig = (value: unknown): HostSettingsPatch => parseConfigObject(value, true)

export function buildNestedSettingsObject(patch: HostSettingsPatch): Record<string, unknown> {
  const nested: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) assignPath(nested, key.split("."), structuredClone(value))
  }
  return nested
}

export function mergeHostAndProjectSettings(hostSettings: HostSettings, projectOverrides: HostSettingsPatch): HostSettings {
  const validated = validateHostSettingsPatch(projectOverrides)
  for (const key of Object.keys(validated) as HostSettingKey[]) {
    if (!HOST_SETTING_BY_KEY[key].projectOverride) throw new Error(`Setting "${key}" cannot be overridden by project config`)
  }
  return applyHostSettingsPatch(hostSettings, validated)
}
