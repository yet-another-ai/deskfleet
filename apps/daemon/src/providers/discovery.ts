import { homedir } from "node:os"
import { posix, win32 } from "node:path"
import { invalidMcpConfigError, type McpServerInput, type ProviderWorkspaceDiscoveryContext } from "@deskfleet/agent-core"
import type { ProviderMcpServerDiscovery } from "@deskfleet/protocol/mcp-servers"
import { providerInput, type AgentProviderInput, type ProviderWorkspaceDiscovery } from "@deskfleet/protocol/provider"
import { getAgentPlugin } from "../acp/registry.ts"
import { mcpServerInput } from "../mcp/server-input.ts"
import { loadShellEnvironment, shellEnvironmentEnabled } from "./shell-environment.ts"

interface DiscoveryDependencies {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  cwd?: string
  shellEnvironment?: () => Promise<Record<string, string>>
  executable?: (path: string) => Promise<boolean>
}

function validateImportedServer(server: McpServerInput): McpServerInput {
  try {
    // Users can rename duplicate or reserved names in the import picker.
    return { ...mcpServerInput({ ...server, name: "imported-mcp" }), name: server.name }
  } catch { throw invalidMcpConfigError() }
}

function discoveryProvider(input: AgentProviderInput & { id?: string }) {
  // A saved provider carries its registry ID alongside the launch settings.
  const { id: _providerId, ...settings } = input
  const provider = providerInput(settings)
  return { provider, plugin: getAgentPlugin(provider.template) }
}

async function discoveryContext(provider: AgentProviderInput, dependencies: DiscoveryDependencies): Promise<ProviderWorkspaceDiscoveryContext | undefined> {
  const platform = dependencies.platform ?? process.platform
  let shell: Record<string, string> = {}
  if (shellEnvironmentEnabled(provider.inheritShellEnvironment, platform)) {
    try { shell = await (dependencies.shellEnvironment?.() ?? loadShellEnvironment()) }
    catch { return undefined }
  }
  const env = Object.fromEntries([...Object.entries(dependencies.env ?? process.env), ...Object.entries(shell), ...Object.entries(provider.env)]
    .map(([key, value]) => [platform === "win32" ? key.toUpperCase() : key, value]))
  const home = dependencies.home ?? (platform === "win32" ? env.USERPROFILE : env.HOME) ?? homedir()
  return { platform, path: platform === "win32" ? win32 : posix, env, home, cwd: dependencies.cwd ?? process.cwd() }
}

export async function discoverProviderWorkspaces(input: AgentProviderInput, dependencies: DiscoveryDependencies = {}): Promise<ProviderWorkspaceDiscovery> {
  const { provider, plugin } = discoveryProvider(input)
  if (!plugin?.discoverWorkspaces) return { supported: false, candidates: [], warnings: [] }
  const context = await discoveryContext(provider, dependencies)
  if (!context) return { supported: true, candidates: [], warnings: ["Could not load the Agent's shell environment to discover workspaces."] }
  return plugin.discoverWorkspaces(context)
}

/** Read configuration only. Never start MCP servers, provider CLIs or authentication helpers. */
export async function discoverProviderMcpServers(input: AgentProviderInput, dependencies: DiscoveryDependencies = {}): Promise<ProviderMcpServerDiscovery> {
  const { provider, plugin } = discoveryProvider(input)
  if (!plugin?.discoverMcpServers) return { supported: false, candidates: [], warnings: [] }
  const context = await discoveryContext(provider, dependencies)
  if (!context) return { supported: true, candidates: [], warnings: ["Could not load the Agent's shell environment to discover MCP servers."] }
  return plugin.discoverMcpServers({ ...context, executable: dependencies.executable, validateServer: validateImportedServer })
}
