import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import {
  applyHostSettingsPatch,
  defaultHostSettings,
  HOST_SETTING_BY_KEY,
  hostSettingKeysInSection,
  isHostSettingKey,
  isHostSettingsSectionKey,
  terminalSettingsFileSchema,
  validateHostSettingsPatch,
  worktreeRootFileSchema,
  type HostSettingKey,
  type HostSettings,
  type HostSettingsPatch,
  type HostSettingsSectionKey,
  type HostSettingsSnapshot,
  type TerminalHostSettings,
} from "@deskfleet/protocol/host-settings"
import { remoteAgentSettings, type RemoteAgentSettings } from "@deskfleet/protocol/remote-agent-settings"
import { defaultWorktreePreferences, validateWorktreePreferences, type WorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import { assertExecutableShell, discoverAvailableShells, resolveSystemDefaultShell } from "../terminals/shells.ts"

// Host settings apply to every Team registration and to daemons already running
// independently of the desktop app, so each read goes to disk.
const REMOTE_AGENT_SETTINGS = "remote-agent-settings.json"
const WORKTREE_PREFERENCES = "worktree-preferences.json"
const WORKTREE_SETTINGS = "worktree-settings.json"
const TERMINAL_SETTINGS = "terminal-settings.json"

async function readSettings<T>(directory: string, filename: string, parse: (value: unknown) => T, missing: () => T): Promise<T> {
  let value: unknown
  try { value = JSON.parse(await readFile(join(directory, filename), "utf8")) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return missing()
    throw error
  }
  return parse(value)
}

async function writeSettings(directory: string, filename: string, value: unknown): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, filename), temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
}

/** Host-wide consent is read for every remote request. */
export function readRemoteAgentSettings(directory: string) {
  return readSettings(directory, REMOTE_AGENT_SETTINGS, value => {
    // A headless host may enable these permissions without configuring read or operate access.
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const keys = Object.keys(value)
      if (keys.length > 0 && keys.every(key => key === "allowSuperAgent" || key === "allowLocalCrossWorkspace" || key === "allowPortForwarding")) {
        return remoteAgentSettings({ allowRead: false, allowOperate: false, ...value })
      }
    }
    return remoteAgentSettings(value)
  }, () => remoteAgentSettings({ allowRead: false, allowOperate: false }))
}

export async function writeRemoteAgentSettings(directory: string, value: RemoteAgentSettings): Promise<Required<RemoteAgentSettings>> {
  const settings = remoteAgentSettings(value)
  await writeSettings(directory, REMOTE_AGENT_SETTINGS, settings)
  return settings
}

/** One host preference, read independently by each Team's cleanup service. */
export function readWorktreePreferences(directory: string): Promise<WorktreePreferences> {
  return readSettings(directory, WORKTREE_PREFERENCES, validateWorktreePreferences, defaultWorktreePreferences)
}

export async function writeWorktreePreferences(directory: string, value: WorktreePreferences): Promise<WorktreePreferences> {
  const settings = validateWorktreePreferences(value)
  await writeSettings(directory, WORKTREE_PREFERENCES, settings)
  return settings
}

/** The worktree storage root; null keeps the default location. */
export function readWorktreeRoot(hostDirectory: string): Promise<string | null> {
  return readSettings(hostDirectory, WORKTREE_SETTINGS, value => {
    const { root } = worktreeRootFileSchema.parse(value)
    if (root !== null && !isAbsolute(root)) throw new Error("Worktree root must be an absolute directory path or null")
    return root
  }, () => null)
}

export async function writeWorktreeRoot(hostDirectory: string, root: string | null): Promise<void> {
  const parsed = worktreeRootFileSchema.parse({ root }).root
  if (parsed !== null) {
    if (!isAbsolute(parsed)) throw new Error("Worktree root must be an absolute directory path or null")
    await mkdir(parsed, { recursive: true, mode: 0o700 })
    if (!(await stat(parsed)).isDirectory()) throw new Error("Worktree root must be a directory")
    await access(parsed, constants.W_OK | constants.X_OK)
  }
  await writeSettings(hostDirectory, WORKTREE_SETTINGS, { root: parsed })
}

/** Host-wide terminal settings; null defaultShell follows the OS user's default login shell. */
export function readTerminalSettings(hostDirectory: string): Promise<TerminalHostSettings> {
  return readSettings(hostDirectory, TERMINAL_SETTINGS, value => {
    const parsed = terminalSettingsFileSchema.parse(value)
    if (parsed.defaultShell !== null && !isAbsolute(parsed.defaultShell)) {
      throw new Error("Default shell must be an absolute executable path or null")
    }
    return parsed
  }, () => ({ defaultShell: null }))
}

export async function readDefaultShell(hostDirectory: string): Promise<string | null> {
  return (await readTerminalSettings(hostDirectory)).defaultShell
}

export async function writeTerminalSettings(hostDirectory: string, value: TerminalHostSettings): Promise<TerminalHostSettings> {
  const settings = terminalSettingsFileSchema.parse(value)
  if (settings.defaultShell !== null) {
    await assertExecutableShell(settings.defaultShell)
  }
  await writeSettings(hostDirectory, TERMINAL_SETTINGS, settings)
  return settings
}

/** Read the complete unified daemon host settings tree. */
export async function readHostSettings(hostDirectory: string): Promise<HostSettings> {
  const [remoteAgents, worktreeRoot, worktreePreferences, terminal] = await Promise.all([
    readRemoteAgentSettings(hostDirectory),
    readWorktreeRoot(hostDirectory),
    readWorktreePreferences(hostDirectory),
    readTerminalSettings(hostDirectory),
  ])
  return {
    remoteAgents,
    worktrees: { root: worktreeRoot, ...worktreePreferences },
    terminal,
  }
}

/** Validate and atomically apply a partial table-driven patch to the affected host setting files. */
export async function patchHostSettings(hostDirectory: string, patch: HostSettingsPatch): Promise<HostSettings> {
  const validated = validateHostSettingsPatch(patch)
  const keys = Object.keys(validated) as HostSettingKey[]
  if (keys.length === 0) return readHostSettings(hostDirectory)

  const current = await readHostSettings(hostDirectory)
  const next = applyHostSettingsPatch(current, validated)

  if (keys.some(key => key.startsWith("remoteAgents."))) {
    await writeRemoteAgentSettings(hostDirectory, next.remoteAgents)
  }
  if (keys.includes("worktrees.root")) {
    await writeWorktreeRoot(hostDirectory, next.worktrees.root)
  }
  if (keys.some(key => key.startsWith("worktrees.") && key !== "worktrees.root")) {
    const { root: _root, ...preferences } = next.worktrees
    await writeWorktreePreferences(hostDirectory, preferences)
  }
  if (keys.some(key => key.startsWith("terminal."))) {
    await writeTerminalSettings(hostDirectory, next.terminal)
  }

  return next
}

/** Reset a single host setting key, a section, or all host settings to their table defaults. */
export async function resetHostSettings(
  hostDirectory: string,
  target?: HostSettingKey | HostSettingsSectionKey,
): Promise<HostSettings> {
  if (target === undefined) {
    const defaults = defaultHostSettings()
    await Promise.all([
      writeRemoteAgentSettings(hostDirectory, defaults.remoteAgents),
      writeWorktreeRoot(hostDirectory, defaults.worktrees.root),
      writeWorktreePreferences(hostDirectory, { branchNaming: defaults.worktrees.branchNaming, cleanup: defaults.worktrees.cleanup }),
      writeTerminalSettings(hostDirectory, defaults.terminal),
    ])
    return defaults
  }
  if (isHostSettingKey(target)) {
    return patchHostSettings(hostDirectory, { [target]: HOST_SETTING_BY_KEY[target].defaultValue } as HostSettingsPatch)
  }
  if (isHostSettingsSectionKey(target)) {
    const patch = Object.fromEntries(
      hostSettingKeysInSection(target).map(key => [key, HOST_SETTING_BY_KEY[key].defaultValue]),
    ) as HostSettingsPatch
    return patchHostSettings(hostDirectory, patch)
  }
  throw new Error(`Unknown setting key: ${target}`)
}

/** Read unified host settings together with live host context (default root and discovered shells). */
export async function readHostSettingsSnapshot(
  hostDirectory: string,
  options: { defaultWorktreeRoot?: string } = {},
): Promise<HostSettingsSnapshot> {
  const [values, availableShells] = await Promise.all([
    readHostSettings(hostDirectory),
    discoverAvailableShells(),
  ])
  return {
    values,
    context: {
      defaultWorktreeRoot: options.defaultWorktreeRoot ?? hostDirectory,
      systemDefaultShell: resolveSystemDefaultShell(),
      availableShells,
    },
  }
}
