import { z } from "zod"
import { HOST_SETTING_DEFINITIONS, type HostSettingDefinition } from "./host-settings.ts"

export const notificationSettingsSchema = z.strictObject({
  enabled: z.boolean().default(true).describe("Allow task notifications."),
  taskCompleted: z.boolean().default(true).describe("Notify on task completion."),
  taskNeedsInput: z.boolean().default(true).describe("Notify when a task needs input."),
})
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>

const keepAwakeFields = {
  agent: z.boolean().describe("Keep this computer and network awake for Agent work while allowing the display to sleep."),
  remoteControl: z.boolean().describe("Keep this computer and its display awake for remote desktop control."),
}

export const keepAwakeStateSchema = z.strictObject(keepAwakeFields)
export type KeepAwakeState = z.infer<typeof keepAwakeStateSchema>

export const keepAwakePatchSchema = z.strictObject({
  agent: keepAwakeFields.agent.optional(),
  remoteControl: keepAwakeFields.remoteControl.optional(),
})
export type KeepAwakePatch = z.infer<typeof keepAwakePatchSchema>

export const appearanceSettingsSchema = z.strictObject({
  language: z.string().default("system").describe("Application language."),
  theme: z.enum(["system", "light", "dark"]).default("system").describe("Light, dark or system theme."),
  interfaceTheme: z.string().default("auto").describe("Interface theme plugin preference."),
  themeHue: z.number().min(0).max(360).nullable().default(null).describe("Custom palette hue."),
  themeHueDynamic: z.boolean().default(false).describe("Cycle the palette hue."),
  interfaceFont: z.string().default("").describe("Interface font family."),
  interfaceTextScale: z.int().default(100).describe("Interface text scale in percent."),
  terminalFont: z.string().default("").describe("Terminal font family."),
  terminalLigatures: z.boolean().default(false).describe("Use terminal font ligatures."),
  terminalSeparateThemes: z.boolean().default(false).describe("Use separate terminal palettes in light and dark mode."),
  terminalTheme: z.string().default("deskfleet").describe("Terminal palette preset."),
  terminalColors: z.record(z.string(), z.string()).default({}).describe("Terminal palette overrides."),
  terminalLightTheme: z.string().default("catppuccin-latte").describe("Light terminal palette preset."),
  terminalLightColors: z.record(z.string(), z.string()).default({}).describe("Light terminal palette overrides."),
  outlineAudio: z.boolean().default(false).describe("Enable the audio outline."),
  outlineAudioRgb: z.boolean().default(false).describe("Use RGB colors for the audio outline."),
  outlineAudioMaxWidth: z.number().min(0).default(48).describe("Maximum width of the audio outline."),
  outlineAudioDecayMs: z.int().min(0).default(140).describe("Audio outline decay time in milliseconds."),
  readingSpotlight: z.boolean().default(false).describe("Highlight the hovered text block."),
  readingSpotlightStyle: z.enum(["under", "aside"]).default("aside").describe("Reading spotlight style."),
})

const registrationWritableSchema = z.strictObject({
  agentProviders: z.array(z.never()).default([]).describe("Agent launch settings for a team on a machine. Supply template only on create."),
  mcpServers: z.array(z.never()).default([]).describe("MCP server connections for a team on a machine."),
})

const registrationCatalogOnlySchema = z.strictObject({
  scheduledTasks: z.array(z.unknown()).default([]).describe("Scheduled tasks configured for a team on a machine."),
  sessionDefaults: z.strictObject({
    coordinator: z.record(z.string(), z.unknown()).nullable().default(null).describe("Default coordinator provider and model."),
    executor: z.record(z.string(), z.unknown()).nullable().default(null).describe("Default executor provider and model."),
    permissionMode: z.string().nullable().default(null).describe("Default provider permission mode."),
    toolApproval: z.enum(["manual", "auto"]).nullable().default(null).describe("Default tool approval policy."),
  }),
  superAgent: z.strictObject({
    followUp: z.strictObject({
      takeoverAllSessions: z.boolean().default(false).describe("Allow Workspace Agent follow-up to take over all sessions."),
    }),
  }),
})

const desktopSettingsSchema = z.strictObject({
  desktop: z.strictObject({
    localAgent: z.strictObject({ enabled: z.boolean().default(true).describe("Run the local Agent on this desktop.") }),
    launchAtStartup: z.boolean().default(false).describe("Start DeskFleet at login."),
    keepAwake: z.strictObject({
      agent: keepAwakeFields.agent.default(false),
      remoteControl: keepAwakeFields.remoteControl.default(false),
    }),
    privacyScreen: z.boolean().default(false).describe("Enable the privacy screen during remote access."),
    linuxKeyring: z.strictObject({ useSystemKeyring: z.boolean().default(true).describe("Use the Linux system keyring.") }),
    windowsDesktopService: z.strictObject({ enabled: z.boolean().default(false).describe("Install and run the Windows desktop service.") }),
    updates: z.strictObject({
      enabled: z.boolean().default(true).describe("Automatically download updates."),
      pauseOnMetered: z.boolean().default(true).describe("Pause downloads on metered networks."),
      installOnQuit: z.boolean().default(true).describe("Install downloaded updates on quit."),
    }),
  }),
})

const clientSettingsSchema = z.strictObject({
  client: z.strictObject({
    developerMode: z.boolean().default(false).describe("Show developer features."),
    dictation: z.boolean().default(true).describe("Enable dictation in the composer."),
    runningSendBehavior: z.enum(["backlog", "steer"]).default("backlog").describe("Choose how to send input while an Agent is running."),
    promptSnippets: z.array(z.unknown()).default([]).describe("Saved prompt commands and their text."),
    workspaceAgentMode: z.boolean().default(false).describe("Enable Workspace Agent navigation."),
    workspaceAgentDisplayName: z.string().default("").describe("Display name of the Workspace Agent."),
    telemetryConsent: z.enum(["granted", "declined"]).nullable().default(null).describe("Analytics and telemetry consent state."),
    preferredApplication: z.string().nullable().default(null).describe("Preferred external editor or application for opening paths."),
    sessionContext: z.enum(["directory", "worktree"]).default("directory").describe("Default execution context for newly created sessions."),
    agentDraftConfiguration: z.record(z.string(), z.unknown()).default({ provider: "codex" }).describe("Last selected provider and model draft configuration for new sessions."),
  }),
  mobile: z.strictObject({
    updates: z.strictObject({
      autoDownload: z.boolean().default(true).describe("Automatically download mobile app updates."),
      pauseOnMetered: z.boolean().default(true).describe("Pause mobile app update downloads on metered networks."),
    }),
  }),
  notifications: notificationSettingsSchema,
  appearance: appearanceSettingsSchema,
})

type JsonNode = { description?: string; type?: string | string[]; enum?: string[]; default?: unknown; anyOf?: JsonNode[]; properties?: Record<string, JsonNode> }
type CatalogKind = HostSettingDefinition["kind"] | "number" | "string" | "object" | "collection"

function walkLeaves(schema: z.ZodType) {
  const leaves: Array<{ key: string; description: string; kind: CatalogKind; defaultValue: unknown; options?: readonly string[] }> = []
  const visit = (node: JsonNode, prefix: string[]): void => {
    if (node.properties) {
      for (const [name, child] of Object.entries(node.properties)) visit(child, [...prefix, name])
      return
    }
    const key = prefix.join(".")
    if (!node.description) throw new Error(`Missing catalog setting description: ${key}`)
    const effective = node.anyOf?.find(b => b.type !== "null") ?? node
    const kind: CatalogKind = effective.enum ? "enum"
      : effective.type === "boolean" ? "boolean"
      : effective.type === "integer" ? "integer"
      : effective.type === "number" ? "number"
      : effective.type === "string" ? "string"
      : effective.type === "array" ? "collection"
      : "object"
    leaves.push({ key, description: node.description, kind, defaultValue: node.default, ...(effective.enum ? { options: effective.enum } : {}) })
  }
  visit(z.toJSONSchema(schema) as JsonNode, [])
  return leaves
}

// Collection entries are validated by the registration's management API.
// Do not flatten user-provided IDs into host setting paths.
export const REGISTRATION_SETTINGS = walkLeaves(registrationWritableSchema).map(entry => ({
  ...entry,
  key: entry.key as "agentProviders" | "mcpServers",
  scope: "registration" as const,
  kind: "collection" as const,
  cliWritable: true as const,
  remoteWritable: true as const,
  projectOverride: false as const,
  actions: ["get", "create", "set", "remove"] as const,
}))

const catalogOnly = (scope: "registration" | "desktop" | "client", schema: z.ZodType) =>
  walkLeaves(schema).map(entry => ({
    ...entry, scope, catalogOnly: true as const, cliWritable: false as const, remoteWritable: false as const, projectOverride: false as const,
  }))

export const SETTINGS_CATALOG = [
  ...HOST_SETTING_DEFINITIONS,
  ...REGISTRATION_SETTINGS,
  ...catalogOnly("registration", registrationCatalogOnlySchema),
  ...catalogOnly("desktop", desktopSettingsSchema),
  ...catalogOnly("client", clientSettingsSchema),
] as const

export function filterSettingsCatalog(prefix?: string) {
  if (prefix === undefined) return [...SETTINGS_CATALOG]
  return SETTINGS_CATALOG.filter(entry => entry.key === prefix || entry.key.startsWith(`${prefix}.`))
}
