import { parseArgs } from "node:util"
import {
  getHostSettingsSection,
  getHostSettingValue,
  HOST_SETTING_BY_KEY,
  HOST_SETTING_DEFINITIONS,
  HOST_SETTINGS_SECTION_KEYS,
  isHostSettingKey,
  isHostSettingsSectionKey,
  parseHostSettingCliValue,
  type HostSettingKey,
  type HostSettingsPatch,
  type HostSettingsSectionKey,
} from "@deskfleet/protocol/host-settings"
import {
  filterSettingsCatalog,
  REGISTRATION_SETTINGS,
  SETTINGS_CATALOG,
} from "@deskfleet/protocol/settings-catalog"
import { daemonControlDirectory } from "../control/discovery.ts"
import {
  patchHostSettings,
  patchProjectConfig,
  readEffectiveHostSettings,
  readHostSettings,
  resetHostSettings,
  resetProjectConfig,
  resolveProjectDirectory,
} from "./host-settings.ts"
import { registrationSettings, type SettingsTransport } from "./registration-settings-cli.ts"

const unknownKey = (key: string) =>
  new Error(`Unknown setting key: ${key}. Run 'deskfleet-daemon settings --help' to list supported keys.`)

function usage(): string {
  const lines = [
    "Usage: deskfleet-daemon settings [get [key] | set <key> <value> | reset <key>] [--global]",
    "       deskfleet-daemon settings list [key-or-section]",
    "       deskfleet-daemon settings <get|create|set|remove> <agentProviders|mcpServers> [id] --team-id ID --machine-id ID",
    "Without --global, get returns effective settings (host + <repo>/.deskfleet/config.json) and set/reset edit project overrides.",
    "Use --global (-g) to read or modify host settings in $DESKFLEET_DAEMON_DIRECTORY/config.json or ~/.deskfleet/config.json.",
    "Registration settings use credentials saved by 'deskfleet-daemon login' (or DESKFLEET_SERVER_URL and DESKFLEET_API_TOKEN overrides). Pipe full JSON to create/set. Only set/remove take an ID.",
    "",
    "Host keys:",
  ]
  for (const definition of HOST_SETTING_DEFINITIONS) {
    const flags = definition.projectOverride ? " [project-overridable]" : " [global-only]"
    lines.push(`  ${definition.key}  ${definition.description} (default: ${JSON.stringify(definition.defaultValue)})${flags}`)
  }
  lines.push("", `Sections accepted by get/reset: ${HOST_SETTINGS_SECTION_KEYS.join(", ")}`)
  return lines.join("\n")
}

async function getSetting(directory: string, cwd: string, globalOnly: boolean, key?: string): Promise<unknown> {
  const all = globalOnly ? await readHostSettings(directory) : await readEffectiveHostSettings(directory, cwd)
  if (!key) return all
  if (isHostSettingKey(key)) return getHostSettingValue(all, key)
  if (isHostSettingsSectionKey(key)) return getHostSettingsSection(all, key)
  throw unknownKey(key)
}

async function setSetting(directory: string, cwd: string, globalOnly: boolean, key: string, raw: string): Promise<unknown> {
  if (!isHostSettingKey(key)) throw unknownKey(key)
  const definition = HOST_SETTING_BY_KEY[key]
  if (!definition.cliWritable) throw new Error("Setting is read-only in the CLI")
  const parsed = parseHostSettingCliValue(key, raw)
  if (globalOnly) {
    const updated = await patchHostSettings(directory, { [key]: parsed } as HostSettingsPatch)
    return getHostSettingValue(updated, key)
  }
  if (!definition.projectOverride) {
    throw new Error(`Setting "${key}" cannot be overridden by project config. Use --global to update host settings.`)
  }
  const projectRoot = await resolveProjectDirectory(cwd)
  await patchProjectConfig(projectRoot, { [key]: parsed } as HostSettingsPatch)
  return getHostSettingValue(await readEffectiveHostSettings(directory, projectRoot), key)
}

async function resetSetting(directory: string, cwd: string, globalOnly: boolean, key: string): Promise<unknown> {
  if (!isHostSettingKey(key) && !isHostSettingsSectionKey(key)) throw unknownKey(key)
  const affectedKeys: HostSettingKey[] = isHostSettingKey(key)
    ? [key]
    : HOST_SETTING_DEFINITIONS.filter(d => d.key.startsWith(`${key}.`)).map(d => d.key)
  if (affectedKeys.some(k => !HOST_SETTING_BY_KEY[k].cliWritable)) {
    throw new Error("Setting is read-only in the CLI")
  }
  if (globalOnly) {
    const updated = await resetHostSettings(directory, key)
    return isHostSettingKey(key) ? getHostSettingValue(updated, key) : getHostSettingsSection(updated, key)
  }
  if (!affectedKeys.some(k => HOST_SETTING_BY_KEY[k].projectOverride)) {
    throw new Error(`Setting "${key}" cannot be overridden by project config. Use --global to reset host settings.`)
  }
  const projectRoot = await resolveProjectDirectory(cwd)
  await resetProjectConfig(projectRoot, key as HostSettingKey | HostSettingsSectionKey)
  const effective = await readEffectiveHostSettings(directory, projectRoot)
  return isHostSettingKey(key) ? getHostSettingValue(effective, key) : getHostSettingsSection(effective, key)
}

export async function runSettingsCli(
  args: string[],
  dependencies: SettingsTransport & { directory?: string; cwd?: string; log?: (line: string) => void } = {},
): Promise<void> {
  const log = dependencies.log ?? console.log
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "team-id": { type: "string" },
      "machine-id": { type: "string" },
      "global": { type: "boolean", short: "g" },
      "help": { type: "boolean", short: "h" },
    },
  })
  if (values.help || positionals[0] === "help") { log(usage()); return }

  const directory = dependencies.directory ?? (dependencies.env?.DESKFLEET_DAEMON_DIRECTORY || daemonControlDirectory())
  const cwd = dependencies.cwd ?? process.cwd()
  const globalOnly = values.global === true
  const [action, ...rest] = positionals
  const hasRemoteTarget = values["team-id"] !== undefined || values["machine-id"] !== undefined

  if (globalOnly && hasRemoteTarget) {
    throw new Error("--global cannot be combined with --team-id or --machine-id")
  }

  const target = REGISTRATION_SETTINGS.find(d => d.key === rest[0])
  if (target && action !== "list") {
    if (globalOnly) throw new Error("--global is not supported for registration settings")
    log(JSON.stringify(
      await registrationSettings(target, action!, rest.slice(1), values["team-id"], values["machine-id"], { ...dependencies, directory }),
      null,
      2,
    ))
    return
  }
  if (hasRemoteTarget) throw new Error("Target flags are only supported for registration settings")

  const [key] = rest
  if (action === "list") {
    if (rest.length > 1) throw new Error("Usage: deskfleet-daemon settings list [key-or-section]")
    if (globalOnly) throw new Error("--global is not supported with 'settings list'")
    const entries = filterSettingsCatalog(key)
    if (key !== undefined && entries.length === 0) throw unknownKey(key)
    log(JSON.stringify(entries, null, 2))
    return
  }
  if (key && SETTINGS_CATALOG.some(d => "catalogOnly" in d && d.catalogOnly && (d.key === key || d.key.startsWith(`${key}.`)))) {
    throw new Error("Catalog only. Use the owning settings UI to view or change this preference.")
  }
  if (!action || action === "get") {
    if (rest.length > 1) throw new Error("Usage: deskfleet-daemon settings get [key] [--global]")
    log(JSON.stringify(await getSetting(directory, cwd, globalOnly, rest[0]), null, 2))
  } else if (action === "set") {
    if (rest.length !== 2) throw new Error("Usage: deskfleet-daemon settings set <key> <value> [--global]")
    log(JSON.stringify(await setSetting(directory, cwd, globalOnly, rest[0]!, rest[1]!), null, 2))
  } else if (action === "reset") {
    if (rest.length !== 1) throw new Error("Usage: deskfleet-daemon settings reset <key> [--global]")
    log(JSON.stringify(await resetSetting(directory, cwd, globalOnly, rest[0]!), null, 2))
  } else {
    throw new Error(`Unknown settings action: ${action}. Run settings --help.`)
  }
}
