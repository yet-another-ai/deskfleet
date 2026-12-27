import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import {
  applyHostSettingsPatch,
  buildNestedSettingsObject,
  defaultHostSettings,
  HOST_SETTING_BY_KEY,
  hostSettingKeysInSection,
  hostSettingsSchema,
  isHostSettingKey,
  isHostSettingsSectionKey,
  mergeHostAndProjectSettings,
  parseHostSettingsConfigFile,
  terminalSettingsFileSchema,
  validateHostSettingsPatch,
  validateProjectConfig,
  worktreeRootFileSchema,
  type HostSettingKey,
  type HostSettings,
  type HostSettingsPatch,
  type HostSettingsSectionKey,
  type HostSettingsSnapshot,
  type TerminalHostSettings,
} from "@deskfleet/protocol/host-settings"
import { remoteAgentSettings, type RemoteAgentSettings } from "@deskfleet/protocol/remote-agent-settings"
import { validateWorktreePreferences, type WorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import { assertExecutableShell, discoverAvailableShells, resolveSystemDefaultShell } from "../terminals/shells.ts"

const CONFIG_FILE = "config.json"
const PROJECT_DIR = ".deskfleet"
const LEGACY_REMOTE = "remote-agent-settings.json"
const LEGACY_WORKTREE_PREFS = "worktree-preferences.json"
const LEGACY_WORKTREE_ROOT = "worktree-settings.json"
const LEGACY_TERMINAL = "terminal-settings.json"

export const hostConfigPath = (hostDirectory: string): string => join(hostDirectory, CONFIG_FILE)
export const projectConfigPath = (repoDirectory: string): string => join(repoDirectory, PROJECT_DIR, CONFIG_FILE)

async function readJsonIfExists(path: string): Promise<{ exists: true; value: unknown } | { exists: false }> {
  try { return { exists: true, value: JSON.parse(await readFile(path, "utf8")) } }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false }
    throw error
  }
}

async function writeJsonAtomic(directory: string, filename: string, value: unknown, mode: number): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, filename), temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode, flag: "wx" })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
}

function parseLegacyRemote(value: unknown): Required<RemoteAgentSettings> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value)
    if (keys.length > 0 && keys.every(k => k === "allowSuperAgent" || k === "allowLocalCrossWorkspace" || k === "allowPortForwarding")) {
      return remoteAgentSettings({ allowRead: false, allowOperate: false, ...value })
    }
  }
  return remoteAgentSettings(value)
}

async function writeHostConfig(hostDirectory: string, settings: HostSettings): Promise<HostSettings> {
  const validated = hostSettingsSchema.parse(settings)
  await writeJsonAtomic(hostDirectory, CONFIG_FILE, validated, 0o600)
  return validated
}

async function ensureWorktreeRoot(root: string | null): Promise<string | null> {
  const parsed = worktreeRootFileSchema.parse({ root }).root
  if (parsed !== null) {
    if (!isAbsolute(parsed)) throw new Error("Worktree root must be an absolute directory path or null")
    await mkdir(parsed, { recursive: true, mode: 0o700 })
    if (!(await stat(parsed)).isDirectory()) throw new Error("Worktree root must be a directory")
    await access(parsed, constants.W_OK | constants.X_OK)
  }
  return parsed
}

/** Read unified <hostDirectory>/config.json, falling back to legacy split files for omitted sections. */
export async function readHostSettings(hostDirectory: string): Promise<HostSettings> {
  const configFile = await readJsonIfExists(hostConfigPath(hostDirectory))
  const patch = configFile.exists ? parseHostSettingsConfigFile(configFile.value) : {}
  const keys = Object.keys(patch) as HostSettingKey[]
  const defaults = defaultHostSettings()
  const readLegacy = (skip: boolean, file: string) =>
    skip ? Promise.resolve({ exists: false as const }) : readJsonIfExists(join(hostDirectory, file))

  const [remote, root, prefs, terminal] = await Promise.all([
    readLegacy(keys.some(k => k.startsWith("remoteAgents.")), LEGACY_REMOTE),
    readLegacy(patch["worktrees.root"] !== undefined, LEGACY_WORKTREE_ROOT),
    readLegacy(keys.some(k => k.startsWith("worktrees.") && k !== "worktrees.root"), LEGACY_WORKTREE_PREFS),
    readLegacy(keys.some(k => k.startsWith("terminal.")), LEGACY_TERMINAL),
  ])

  const parsedRoot = root.exists ? worktreeRootFileSchema.parse(root.value).root : defaults.worktrees.root
  if (parsedRoot !== null && !isAbsolute(parsedRoot)) throw new Error("Worktree root must be an absolute directory path or null")
  const parsedTerminal = terminal.exists ? terminalSettingsFileSchema.parse(terminal.value) : defaults.terminal
  if (parsedTerminal.defaultShell !== null && !isAbsolute(parsedTerminal.defaultShell)) throw new Error("Default shell must be an absolute executable path or null")

  const base: HostSettings = {
    remoteAgents: remote.exists ? parseLegacyRemote(remote.value) : defaults.remoteAgents,
    worktrees: {
      root: parsedRoot,
      ...(prefs.exists ? validateWorktreePreferences(prefs.value) : { branchNaming: defaults.worktrees.branchNaming, cleanup: defaults.worktrees.cleanup }),
    },
    terminal: parsedTerminal,
  }
  return keys.length > 0 ? applyHostSettingsPatch(base, patch) : hostSettingsSchema.parse(base)
}

export const readRemoteAgentSettings = async (directory: string) => (await readHostSettings(directory)).remoteAgents
export const readWorktreeRoot = async (directory: string) => (await readHostSettings(directory)).worktrees.root
export const readTerminalSettings = async (directory: string) => (await readHostSettings(directory)).terminal
export const readDefaultShell = async (directory: string) => (await readHostSettings(directory)).terminal.defaultShell
export async function readWorktreePreferences(directory: string): Promise<WorktreePreferences> {
  const { root: _root, ...preferences } = (await readHostSettings(directory)).worktrees
  return preferences
}

export async function writeRemoteAgentSettings(directory: string, value: RemoteAgentSettings): Promise<Required<RemoteAgentSettings>> {
  const settings = remoteAgentSettings(value)
  await writeHostConfig(directory, { ...(await readHostSettings(directory)), remoteAgents: settings })
  return settings
}

export async function writeWorktreePreferences(directory: string, value: WorktreePreferences): Promise<WorktreePreferences> {
  const settings = validateWorktreePreferences(value)
  const current = await readHostSettings(directory)
  await writeHostConfig(directory, { ...current, worktrees: { root: current.worktrees.root, ...settings } })
  return settings
}

export async function writeWorktreeRoot(directory: string, root: string | null): Promise<void> {
  const parsed = await ensureWorktreeRoot(root)
  const current = await readHostSettings(directory)
  await writeHostConfig(directory, { ...current, worktrees: { ...current.worktrees, root: parsed } })
}

export async function writeTerminalSettings(directory: string, value: TerminalHostSettings): Promise<TerminalHostSettings> {
  const settings = terminalSettingsFileSchema.parse(value)
  if (settings.defaultShell !== null) await assertExecutableShell(settings.defaultShell)
  await writeHostConfig(directory, { ...(await readHostSettings(directory)), terminal: settings })
  return settings
}

export async function patchHostSettings(hostDirectory: string, patch: HostSettingsPatch): Promise<HostSettings> {
  const validated = validateHostSettingsPatch(patch)
  const keys = Object.keys(validated) as HostSettingKey[]
  if (keys.length === 0) return readHostSettings(hostDirectory)
  const next = applyHostSettingsPatch(await readHostSettings(hostDirectory), validated)
  if (keys.includes("worktrees.root")) await ensureWorktreeRoot(next.worktrees.root)
  if (keys.includes("terminal.defaultShell") && next.terminal.defaultShell !== null) await assertExecutableShell(next.terminal.defaultShell)
  return writeHostConfig(hostDirectory, next)
}

export async function resetHostSettings(hostDirectory: string, target?: HostSettingKey | HostSettingsSectionKey): Promise<HostSettings> {
  if (target === undefined) return writeHostConfig(hostDirectory, defaultHostSettings())
  if (isHostSettingKey(target)) return patchHostSettings(hostDirectory, { [target]: structuredClone(HOST_SETTING_BY_KEY[target].defaultValue) } as HostSettingsPatch)
  if (isHostSettingsSectionKey(target)) {
    return patchHostSettings(hostDirectory, Object.fromEntries(
      hostSettingKeysInSection(target).map(k => [k, structuredClone(HOST_SETTING_BY_KEY[k].defaultValue)]),
    ) as HostSettingsPatch)
  }
  throw new Error(`Unknown setting key: ${target}`)
}

async function assertWithinRoot(rootReal: string, targetPath: string): Promise<void> {
  const rel = relative(rootReal, await realpath(targetPath))
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("Project config path escapes the repository root")
}

async function locateProjectRoot(startDirectory: string): Promise<string | undefined> {
  let current: string
  try {
    if (!(await stat(startDirectory)).isDirectory()) return undefined
    current = await realpath(startDirectory)
  } catch { return undefined }
  const exists = (p: string) => lstat(p).then(() => true, (e: NodeJS.ErrnoException) => e.code === "ENOENT" ? false : Promise.reject(e))
  while (true) {
    if (await exists(projectConfigPath(current)) || await exists(join(current, ".git"))) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

export async function resolveProjectDirectory(startDirectory: string): Promise<string> {
  const found = await locateProjectRoot(startDirectory)
  if (found) return found
  if (!(await stat(startDirectory)).isDirectory()) throw new Error(`Project path is not a directory: ${startDirectory}`)
  return realpath(startDirectory)
}

export async function readProjectConfig(repoDirectory: string): Promise<HostSettingsPatch> {
  const repoReal = await realpath(repoDirectory)
  const file = projectConfigPath(repoReal)
  const parsed = await readJsonIfExists(file)
  if (!parsed.exists) return {}
  await assertWithinRoot(repoReal, join(repoReal, PROJECT_DIR))
  await assertWithinRoot(repoReal, file)
  return validateProjectConfig(parsed.value)
}

export interface EffectiveHostSettingsOptions {
  /**
   * When explicitly `false`, ignore `.deskfleet/config.json` project overrides.
   * Untrusted Workspaces must pass `false` so a checkout cannot escalate cleanup.
   * Omitted (CLI / no Workspace context) keeps applying project overrides.
   */
  workspaceTrusted?: boolean
}

export async function readEffectiveHostSettings(
  hostDirectory: string,
  startDirectory?: string,
  options: EffectiveHostSettingsOptions = {},
): Promise<HostSettings> {
  const host = await readHostSettings(hostDirectory)
  if (options.workspaceTrusted === false) return host
  const root = startDirectory ? await locateProjectRoot(startDirectory) : undefined
  return root ? mergeHostAndProjectSettings(host, await readProjectConfig(root)) : host
}

export async function readEffectiveWorktreePreferences(
  hostDirectory: string,
  startDirectory?: string,
  options: EffectiveHostSettingsOptions = {},
): Promise<WorktreePreferences> {
  const { root: _root, ...preferences } = (await readEffectiveHostSettings(hostDirectory, startDirectory, options)).worktrees
  return preferences
}

export async function patchProjectConfig(repoDirectory: string, patch: HostSettingsPatch): Promise<HostSettingsPatch> {
  const validated = validateHostSettingsPatch(patch)
  for (const key of Object.keys(validated) as HostSettingKey[]) {
    if (!HOST_SETTING_BY_KEY[key].projectOverride) throw new Error(`Setting "${key}" cannot be overridden by project config`)
  }
  const repoReal = await realpath(repoDirectory)
  const next: HostSettingsPatch = { ...(await readProjectConfig(repoReal)), ...validated }
  const dir = join(repoReal, PROJECT_DIR)
  await mkdir(dir, { recursive: true, mode: 0o755 })
  await assertWithinRoot(repoReal, dir)
  await writeJsonAtomic(dir, CONFIG_FILE, buildNestedSettingsObject(next), 0o644)
  return next
}

export async function resetProjectConfig(repoDirectory: string, target?: HostSettingKey | HostSettingsSectionKey): Promise<HostSettingsPatch> {
  const repoReal = await realpath(repoDirectory)
  const next: Record<string, unknown> = { ...(await readProjectConfig(repoReal)) }
  if (target === undefined) {
    for (const key of Object.keys(next)) delete next[key]
  } else if (isHostSettingKey(target)) {
    if (!HOST_SETTING_BY_KEY[target].projectOverride) throw new Error(`Setting "${target}" cannot be overridden by project config`)
    delete next[target]
  } else if (isHostSettingsSectionKey(target)) {
    const keys = hostSettingKeysInSection(target).filter(k => HOST_SETTING_BY_KEY[k].projectOverride)
    if (keys.length === 0) throw new Error(`Section "${target}" has no project-overridable settings`)
    for (const key of keys) delete next[key]
  } else {
    throw new Error(`Unknown setting key: ${target}`)
  }
  if ((await readJsonIfExists(projectConfigPath(repoReal))).exists) {
    const dir = join(repoReal, PROJECT_DIR)
    await assertWithinRoot(repoReal, dir)
    await writeJsonAtomic(dir, CONFIG_FILE, buildNestedSettingsObject(next as HostSettingsPatch), 0o644)
  }
  return next as HostSettingsPatch
}

export async function readHostSettingsSnapshot(
  hostDirectory: string,
  options: { defaultWorktreeRoot?: string } = {},
): Promise<HostSettingsSnapshot> {
  const [values, availableShells] = await Promise.all([readHostSettings(hostDirectory), discoverAvailableShells()])
  return {
    values,
    context: {
      defaultWorktreeRoot: options.defaultWorktreeRoot ?? hostDirectory,
      systemDefaultShell: resolveSystemDefaultShell(),
      availableShells,
    },
  }
}
