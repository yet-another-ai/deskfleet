import { centralUrl } from "@deskfleet/protocol/central"
import type { ManagementMethods } from "@deskfleet/protocol/management"
import { providerInput, providerSettings, validateProviderId } from "@deskfleet/protocol/provider"
import { REGISTRATION_SETTINGS } from "@deskfleet/protocol/settings-catalog"
import { validateMcpServerId } from "../mcp/server-input.ts"

type Definition = (typeof REGISTRATION_SETTINGS)[number]
type Method = Extract<keyof ManagementMethods, `${"provider" | "mcpServer"}${"List" | "Create" | "Update" | "Remove"}`>
export interface SettingsTransport {
  input?: AsyncIterable<string | Uint8Array>
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
}

async function readInput(input: AsyncIterable<string | Uint8Array>) {
  if (input === process.stdin && process.stdin.isTTY) throw new Error("Pipe a complete JSON object to stdin")
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of input) {
    const buffer = Buffer.from(chunk)
    if ((bytes += buffer.length) > 1024 * 1024) throw new Error("Settings input exceeds 1 MiB")
    chunks.push(buffer)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (value && typeof value === "object" && !Array.isArray(value)) return value
  } catch { /* Parser diagnostics may contain secrets. */ }
  throw new Error("Expected a JSON object on stdin")
}

export async function registrationSettings(
  definition: Definition, action: string, args: string[], team: string | undefined, machine: string | undefined,
  transport: SettingsTransport,
) {
  if (!team || !machine || [team, machine].some(id => !/^[a-zA-Z0-9_-]+$/u.test(id))) {
    throw new Error("Provide both --team-id and --machine-id")
  }
  if (!definition.actions.some(a => a === action) || (action !== "get" && !(definition.cliWritable && definition.remoteWritable))) {
    throw new Error("Unsupported registration settings action")
  }
  const needsId = action === "set" || action === "remove"
  if (args.length !== (needsId ? 1 : 0)) throw new Error(needsId ? "Supply one entry ID" : "Unexpected arguments")
  const provider = definition.key === "agentProviders"
  const id = args[0]!
  if (needsId) {
    if (provider) validateProviderId(id)
    else validateMcpServerId(id)
  }
  const { DESKFLEET_SERVER_URL: server, DESKFLEET_API_TOKEN: token } = transport.env ?? process.env
  if (!server || !token?.trim()) throw new Error("Set DESKFLEET_SERVER_URL and DESKFLEET_API_TOKEN for authenticated management")
  const endpoint = `${centralUrl(server)}/api/teams/${team}/machines/${machine}/rpc`
  async function call<M extends Method>(method: M, params: ManagementMethods[M]["params"]): Promise<ManagementMethods[M]["result"]> {
    const response = await (transport.fetch ?? fetch)(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ method, params }),
    })
    if (!response.ok) throw new Error(`${method} failed (HTTP ${response.status})`)
    if (response.status === 204) return null as ManagementMethods[M]["result"]
    try { return await response.json() }
    catch { throw new Error("Invalid management response") }
  }
  // Never print launch arguments, URLs, environment variables or authentication headers.
  const summary = ({ id, name }: { id: string; name: string }) => ({ id, name })
  if (action === "get") return provider
    ? (await call("providerList", {})).providers.map(summary)
    : (await call("mcpServerList", {})).servers.map(summary)
  if (action === "remove") {
    if (provider) await call("providerRemove", { providerId: id })
    else await call("mcpServerRemove", { serverId: id })
    return { removed: id }
  }
  const input = await readInput(transport.input ?? process.stdin)
  if (provider) return summary(action === "create"
    ? await call("providerCreate", { provider: providerInput(input) })
    : await call("providerUpdate", { providerId: id, changes: providerSettings(input) }))
  // The target daemon validates executable paths for its own OS.
  return summary(action === "create"
    ? await call("mcpServerCreate", { server: input })
    : await call("mcpServerUpdate", { serverId: id, changes: input }))
}
