import { parseArgs } from "node:util"
import {
  getHostSettingsSection,
  getHostSettingValue,
  HOST_SETTING_DEFINITIONS,
  HOST_SETTINGS_SECTION_KEYS,
  isHostSettingKey,
  isHostSettingsSectionKey,
  parseHostSettingCliValue,
  type HostSettingsPatch,
} from "@deskfleet/protocol/host-settings"
import { daemonControlDirectory } from "../control/discovery.ts"
import { patchHostSettings, readHostSettings, resetHostSettings } from "./host-settings.ts"

const unknownKey = (key: string) => new Error(`Unknown setting key: ${key}. Run 'deskfleet-daemon settings --help' to list supported keys.`)

function usage(): string {
  const lines = [
    "Usage: deskfleet-daemon settings [get [key] | set <key> <value> | reset <key>]",
    "",
    "Keys (stored in $DESKFLEET_DAEMON_DIRECTORY or ~/.deskfleet; apply immediately):",
  ]
  for (const definition of HOST_SETTING_DEFINITIONS) {
    lines.push(`  ${definition.key}  (default: ${JSON.stringify(definition.defaultValue)})`)
  }
  lines.push("", `Sections accepted by get/reset: ${HOST_SETTINGS_SECTION_KEYS.join(", ")}`)
  return lines.join("\n")
}

async function getSetting(directory: string, key?: string): Promise<unknown> {
  const all = await readHostSettings(directory)
  if (!key) return all
  if (isHostSettingKey(key)) return getHostSettingValue(all, key)
  if (isHostSettingsSectionKey(key)) return getHostSettingsSection(all, key)
  throw unknownKey(key)
}

async function setSetting(directory: string, key: string, raw: string): Promise<unknown> {
  if (!isHostSettingKey(key)) throw unknownKey(key)
  const parsed = parseHostSettingCliValue(key, raw)
  const updated = await patchHostSettings(directory, { [key]: parsed } as HostSettingsPatch)
  return getHostSettingValue(updated, key)
}

async function resetSetting(directory: string, key: string): Promise<unknown> {
  if (!isHostSettingKey(key) && !isHostSettingsSectionKey(key)) throw unknownKey(key)
  const updated = await resetHostSettings(directory, key)
  return isHostSettingKey(key) ? getHostSettingValue(updated, key) : getHostSettingsSection(updated, key)
}

export async function runSettingsCli(args: string[], dependencies: { directory?: string; log?: (line: string) => void } = {}): Promise<void> {
  const log = dependencies.log ?? console.log
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { help: { type: "boolean", short: "h" } } })
  if (values.help || positionals[0] === "help") { log(usage()); return }
  const directory = dependencies.directory ?? daemonControlDirectory()
  const [action, ...rest] = positionals
  if (!action || action === "get") {
    if (rest.length > 1) throw new Error("Usage: deskfleet-daemon settings get [key]")
    log(JSON.stringify(await getSetting(directory, rest[0]), null, 2))
  } else if (action === "set") {
    if (rest.length !== 2) throw new Error("Usage: deskfleet-daemon settings set <key> <value>")
    log(JSON.stringify(await setSetting(directory, rest[0]!, rest[1]!), null, 2))
  } else if (action === "reset") {
    if (rest.length !== 1) throw new Error("Usage: deskfleet-daemon settings reset <key>")
    log(JSON.stringify(await resetSetting(directory, rest[0]!), null, 2))
  } else {
    throw new Error(`Unknown settings action: ${action}. Use get, set, or reset.`)
  }
}
