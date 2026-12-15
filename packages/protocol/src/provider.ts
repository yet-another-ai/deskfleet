import type { TerminalSummary } from "./terminal.ts"
import type { ProviderMcpServerDiscovery } from "./mcp-servers.ts"
export type { ProviderMcpServerCandidate, ProviderMcpServerDiscovery } from "./mcp-servers.ts"

export type AgentProviderTemplateId = "codex" | "claude-code" | "cursor" | "grok" | "grok-unified" | "pi" | "omp" | "deepseek-harness" | "antigravity" | "codebuddy" | "acp"

export interface AgentProviderTemplate {
  id: AgentProviderTemplateId
  name: string
  defaultBinaryPath: string
  supportsUsage?: boolean
}

export interface AgentProviderSettings {
  name: string
  /** Optional bundled icon slug; omission uses the template's default icon. */
  icon?: string
  binaryPath?: string
  /** Load exported variables from the user's interactive login shell. */
  inheritShellEnvironment?: boolean
  env: Record<string, string>
}

export interface AgentProviderInput extends AgentProviderSettings {
  template: AgentProviderTemplateId
}

export interface AgentProviderConfig extends AgentProviderInput {
  id: string
}

export interface ProviderUpdate {
  currentVersion: string
  latestVersion: string
  status: "available" | "updating" | "error"
  error?: string
}

/** Pending updates keyed by CLI template; a machine has one official installation per template. */
export type ProviderTemplateUpdates = Partial<Record<AgentProviderTemplateId, ProviderUpdate>>

export interface ProviderSnapshot {
  /** Opaque settings revision; contains no launch settings or credential-derived data. */
  revision: string
  /** Default on the machine that owns this provider registry. */
  shellEnvironmentDefault: boolean
  templates: AgentProviderTemplate[]
  providers: AgentProviderConfig[]
}

export interface ProviderTestResult {
  /** The ACP agent's reported title or name; bundled bridges report themselves. */
  agentName: string
}

export interface ProviderWorkspaceCandidate {
  name: string
  path: string
  source: string
}

/** Existing project directories discovered on the configured provider's machine. */
export interface ProviderWorkspaceDiscovery {
  supported: boolean
  candidates: ProviderWorkspaceCandidate[]
  warnings: string[]
}

/** Executable discovery and read-only credential status, independent of ACP sessions. */
export interface ProviderProbeResult {
  status: "found" | "missing" | "invalid"
  binaryPath?: string
  version?: string
  message?: string
  auth: "authenticated" | "unauthenticated" | "unknown"
  installable: boolean
  loginAvailable: boolean
  installMessage?: string
}

/** Bounds a provider test below the local control client's request timeout. */
export const PROVIDER_TEST_TIMEOUT_MS = 30_000

export interface ProviderMethods {
  providerList: { params: Record<string, never>; result: ProviderSnapshot }
  providerCreate: { params: { provider: AgentProviderInput }; result: AgentProviderConfig }
  providerUpdate: { params: { providerId: string; changes: AgentProviderSettings }; result: AgentProviderConfig }
  providerRemove: { params: { providerId: string }; result: null }
  providerTest: { params: { provider: AgentProviderInput }; result: ProviderTestResult }
  providerProbe: { params: { provider: AgentProviderInput }; result: ProviderProbeResult }
  providerDiscoverWorkspaces: { params: { providerId: string }; result: ProviderWorkspaceDiscovery }
  providerDiscoverMcpServers: { params: { providerId: string }; result: ProviderMcpServerDiscovery }
  providerInstall: { params: { provider: AgentProviderInput }; result: TerminalSummary }
  providerLogin: { params: { provider: AgentProviderInput }; result: TerminalSummary }
}

export type ProviderEvent = { kind: "providersChanged" }

export const AGENT_PROVIDER_TEMPLATES: readonly AgentProviderTemplate[] = [
  { id: "codex", name: "Codex", defaultBinaryPath: "codex", supportsUsage: true },
  { id: "claude-code", name: "Claude Code", defaultBinaryPath: "claude", supportsUsage: true },
  { id: "cursor", name: "Cursor", defaultBinaryPath: "agent" },
  { id: "grok", name: "Grok", defaultBinaryPath: "grok" },
  { id: "grok-unified", name: "Grok (Unified)", defaultBinaryPath: "grok" },
  { id: "pi", name: "Pi Coding Agent", defaultBinaryPath: "pi" },
  { id: "omp", name: "Oh My Pi", defaultBinaryPath: "omp", supportsUsage: true },
  { id: "deepseek-harness", name: "DeepSeek Harness", defaultBinaryPath: "dsh" },
  { id: "antigravity", name: "Antigravity", defaultBinaryPath: "agy", supportsUsage: true },
  { id: "codebuddy", name: "CodeBuddy Code", defaultBinaryPath: "codebuddy" },
  { id: "acp", name: "ACP", defaultBinaryPath: "acp-agent" },
]

export function supportsProviderUsage(template?: AgentProviderTemplateId): boolean {
  return AGENT_PROVIDER_TEMPLATES.some(entry => entry.id === template && entry.supportsUsage)
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected provider settings")
  return value as Record<string, unknown>
}

export function validateProviderId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new Error("Invalid provider ID")
}

const LEGACY_ANTIGRAVITY_BINARY = /(?:^|[/\\])agy_acp_server(?:\.(?:par|exe))?$/iu

/** Normalize blank or retired legacy binary paths to the template default at the execution boundary. */
export function providerSettings(value: unknown): AgentProviderSettings {
  const settings = object(value)
  if (Object.keys(settings).some(key => !["name", "icon", "binaryPath", "inheritShellEnvironment", "env"].includes(key))) {
    throw new Error("Only provider settings can be edited; the template is fixed")
  }
  if (typeof settings.name !== "string" || !settings.name.trim() || settings.name.length > 256 || settings.name.includes("\0")) {
    throw new Error("Provider names must contain between 1 and 256 characters")
  }
  if (settings.icon !== undefined && (typeof settings.icon !== "string" || settings.icon.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(settings.icon))) {
    throw new Error("Invalid provider icon")
  }
  if (settings.binaryPath !== undefined && (typeof settings.binaryPath !== "string" || settings.binaryPath.length > 4096 || settings.binaryPath.includes("\0"))) {
    throw new Error("Invalid provider binary path")
  }
  if (settings.inheritShellEnvironment !== undefined && typeof settings.inheritShellEnvironment !== "boolean") {
    throw new Error("Invalid shell environment setting")
  }
  const env = object(settings.env)
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) throw new Error("Invalid environment variable name")
    if (typeof value !== "string" || value.includes("\0")) throw new Error("Environment variable values must be strings without null characters")
  }
  const rawBinaryPath = settings.binaryPath?.trim()
  const binaryPath = rawBinaryPath && !LEGACY_ANTIGRAVITY_BINARY.test(rawBinaryPath) ? rawBinaryPath : undefined
  return {
    name: settings.name.trim(),
    ...(settings.icon !== undefined ? { icon: settings.icon } : {}),
    ...(binaryPath ? { binaryPath } : {}),
    ...(settings.inheritShellEnvironment !== undefined ? { inheritShellEnvironment: settings.inheritShellEnvironment as boolean } : {}),
    env: Object.fromEntries(Object.entries(env)) as Record<string, string>,
  }
}

export function providerInput(value: unknown): AgentProviderInput {
  const { template, ...settings } = object(value)
  const known = AGENT_PROVIDER_TEMPLATES.find(known => known.id === template)
  if (!known) throw new Error("Unknown Agent provider template")
  return { ...providerSettings(settings), template: known.id }
}

type Params = Record<string, unknown>

const checkTarget = (params: Params) => validateProviderId(params.providerId)
const checkDraft = (params: Params) => { providerInput(params.provider) }

/** Require a runtime validator for every provider method in the wire contract. */
const validators = {
  providerList: () => {},
  providerCreate: checkDraft,
  providerUpdate(params) { checkTarget(params); providerSettings(params.changes) },
  providerRemove: checkTarget,
  providerTest: checkDraft,
  providerProbe: checkDraft,
  providerDiscoverWorkspaces: checkTarget,
  providerDiscoverMcpServers: checkTarget,
  providerInstall: checkDraft,
  providerLogin: checkDraft,
} satisfies Record<keyof ProviderMethods, (params: Params) => void>

export function validateProviderParams(method: string, params: Params): method is keyof ProviderMethods {
  if (!Object.hasOwn(validators, method)) return false
  validators[method as keyof ProviderMethods](params)
  return true
}
