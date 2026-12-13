import { isAbsolute } from "pathe"
import { z } from "zod"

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
    allowRead: z.boolean().default(false).meta({ localOnly: true }),
    allowOperate: z.boolean().default(false).meta({ localOnly: true }),
    allowSessions: z.boolean().default(false).meta({ localOnly: true }),
    allowWorkspaces: z.boolean().default(false).meta({ localOnly: true }),
    allowPortForwarding: z.boolean().default(false).meta({ localOnly: true }),
    allowSuperAgent: z.boolean().default(false).meta({ localOnly: true }),
    allowLocalCrossWorkspace: z.boolean().default(false).meta({ localOnly: true }),
  }).prefault({}),
  worktrees: z.strictObject({
    branchNaming: z.enum(["semantic", "session"]).default("semantic").meta({ resettable: true }),
    cleanup: z.strictObject({
      archived: z.boolean().default(true),
      merged: z.boolean().default(true),
      inactive: z.boolean().default(true),
      inactiveDays: boundedDays(1, 3650).default(5).meta({ attachedTo: "worktrees.cleanup.inactive" }),
      settled: z.boolean().default(true).meta({ advanced: true }),
      settledDays: boundedDays(0, 3650).default(6).meta({ advanced: true, attachedTo: "worktrees.cleanup.settled" }),
      unchanged: z.boolean().default(true).meta({ advanced: true }),
      keepLocalChanges: z.enum(["uncommitted", "all", "none"]).default("uncommitted").meta({ advanced: true }),
    }).prefault({}),
    root: nullableAbsolutePath("Worktree root must be an absolute directory path or null")
      .default(null)
      .meta({ format: "directory", resettable: true }),
  }).prefault({}),
  terminal: z.strictObject({
    defaultShell: nullableAbsolutePath("Default shell must be an absolute executable path or null")
      .default(null)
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
  [K in keyof T & string]: NonNullable<T[K]> extends Record<string, unknown>
    ? LeafEntries<NonNullable<T[K]>, `${Prefix}${K}.`>
    : [key: `${Prefix}${K}`, value: T[K]]
}[keyof T & string]

type SectionPaths<T, Prefix extends string = ""> = {
  [K in keyof T & string]: NonNullable<T[K]> extends Record<string, unknown>
    ? `${Prefix}${K}` | SectionPaths<NonNullable<T[K]>, `${Prefix}${K}.`>
    : never
}[keyof T & string]

export type HostSettingKey = LeafEntries<HostSettings>[0]
export type HostSettingValueMap = { [E in LeafEntries<HostSettings> as E[0]]: E[1] }
export type HostSettingsPatch = { [K in HostSettingKey]?: HostSettingValueMap[K] }
export type HostSettingsSectionKey = SectionPaths<HostSettings>

type JsonField = {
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
    section: HostSettingSection
    kind: "boolean" | "enum" | "integer" | "directory" | "shell"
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
      ?? (node.enum ? "enum" : node.type === "boolean" ? "boolean" : "integer")
    fields.push({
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
  if ((kind === "directory" || kind === "shell") && raw === "null") {
    throw new Error(`Use 'deskfleet-daemon settings reset ${key}' to restore the default`)
  }
  return validateHostSettingValue(key, raw)
}
