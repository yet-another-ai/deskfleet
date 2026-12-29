import { randomUUID } from "node:crypto"
import { unwatchFile, watchFile } from "node:fs"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RequestError } from "@agentclientprotocol/sdk/unstable"
import { extractErrorDataDetail, formatErrorMessage } from "@deskfleet/protocol/error-message"
import { commandEnvironment } from "../acp/command-path.ts"
import type { AgentConfig, AgentProvider } from "../acp/connection.ts"
import { defaultAgentProvider, getAgentPlugin, getDaemonAgentProvider } from "../acp/registry.ts"
import { providerEnvironment } from "./environment.ts"
import { resolveProviderLaunchBinary } from "./setup.ts"
import { loadShellEnvironment, shellEnvironmentEnabled } from "./shell-environment.ts"
import {
  AGENT_PROVIDER_TEMPLATES, PROVIDER_TEST_TIMEOUT_MS, providerInput, providerSettings, validateProviderId,
  type AgentProviderConfig, type AgentProviderInput, type AgentProviderSettings, type AgentProviderTemplateId, type ProviderSnapshot, type ProviderTestResult,
} from "@deskfleet/protocol/provider"

/** ACP adapters often put the actual cause in error data behind a generic JSON-RPC message. */
function testFailure(error: unknown): string {
  if ((error as { code?: unknown } | null)?.code === RequestError.authRequired().code) {
    return "Authentication required. Use the Log in button before testing the connection."
  }
  const detail = extractErrorDataDetail((error as { data?: unknown } | null | undefined)?.data)
  if (detail) return detail
  return formatErrorMessage(error)
}

/** Machine-local launch settings stay outside the synchronized conversation journal. */
export class AgentProviders {
  readonly #directory: string
  readonly #path: string
  readonly #commandDirectory?: string
  readonly #resolveBinary: typeof resolveProviderLaunchBinary
  readonly #providerByTemplate: Record<AgentProviderTemplateId, AgentProvider>
  readonly #shellProviderByTemplate: Record<AgentProviderTemplateId, AgentProvider>
  readonly #listeners = new Set<() => void>()
  #desktopRouteFiles = new Set<string>()
  #providers: AgentProviderConfig[] = []
  #revision = randomUUID()
  #queue: Promise<unknown> = Promise.resolve()

  constructor(
    directory: string, codexOverride: AgentProvider = defaultAgentProvider,
    commandDirectory?: string, resolveBinary = resolveProviderLaunchBinary,
  ) {
    this.#resolveBinary = resolveBinary
    this.#directory = directory
    this.#path = join(directory, "agent-providers.json")
    this.#commandDirectory = commandDirectory
    this.#providerByTemplate = Object.fromEntries(
      AGENT_PROVIDER_TEMPLATES.map(template => [
        template.id,
        template.id === "codex" ? codexOverride : getDaemonAgentProvider(template.id),
      ]),
    ) as Record<AgentProviderTemplateId, AgentProvider>
    this.#shellProviderByTemplate = Object.fromEntries(
      Object.entries(this.#providerByTemplate).map(([template, actualProvider]) => [template, {
        id: actualProvider.id,
        async connect(config: AgentConfig, client: Parameters<AgentProvider["connect"]>[1]) {
          const shell = await loadShellEnvironment(undefined, client.signal)
          client.signal?.throwIfAborted()
          const env = commandEnvironment({ ...shell, ...config.env }, config.commandDirectory)
          const terminals = client.terminals ? { ...client.terminals, env } : undefined
          return actualProvider.connect({ ...config, env }, { ...client, ...(terminals ? { terminals } : {}) })
        },
        ...(actualProvider.readUsage ? {
          async readUsage(config: AgentConfig, signal?: AbortSignal) {
            const shell = await loadShellEnvironment(undefined, signal)
            signal?.throwIfAborted()
            const env = commandEnvironment({ ...shell, ...config.env }, config.commandDirectory)
            return actualProvider.readUsage!({ ...config, env }, signal)
          },
        } : {}),
      }]),
    ) as Record<AgentProviderTemplateId, AgentProvider>
  }

  async init(): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 })
    let data: string
    try { data = await readFile(this.#path, "utf8") }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      const providers: AgentProviderConfig[] = []
      await this.#save(providers)
      this.#providers = providers
      this.#revision = randomUUID()
      return
    }
    const value: unknown = JSON.parse(data)
    if (!value || typeof value !== "object" || !("providers" in value) || !Array.isArray(value.providers)) {
      throw new Error("Invalid Agent provider configuration")
    }
    const ids = new Set<string>()
    let migrated = false
    const providers = value.providers.map((entry: unknown) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid Agent provider configuration")
      const { id, ...input } = entry as Record<string, unknown>
      validateProviderId(id)
      if (ids.has(id)) throw new Error("Duplicate Agent provider ID")
      ids.add(id)
      const rawBinaryPath = typeof input.binaryPath === "string" ? input.binaryPath.trim() || undefined : undefined
      const normalized = providerInput(input)
      if (rawBinaryPath && !normalized.binaryPath) migrated = true
      return { id, ...normalized }
    })
    if (migrated) await this.#save(providers)
    this.#providers = providers
    this.#revision = randomUUID()
  }

  snapshot(): ProviderSnapshot {
    const templates = AGENT_PROVIDER_TEMPLATES.map(template => ({ ...template }))
    return { revision: this.#revision, shellEnvironmentDefault: shellEnvironmentEnabled(undefined), templates, providers: structuredClone(this.#providers) }
  }

  /** Public display fields and an opaque revision may enter the central catalog replica. */
  metadata() {
    return {
      revision: this.#revision,
      templates: AGENT_PROVIDER_TEMPLATES.map(({ id, name }) => ({ id, name })),
      providers: this.#providers.map(({ id, name, template, icon }) => ({ id, name, template, ...(icon ? { icon } : {}) })),
    }
  }

  get(id: string): AgentProviderConfig {
    validateProviderId(id)
    const provider = this.#providers.find(provider => provider.id === id)
    if (!provider) throw new Error("Agent provider is unavailable; configure it in Settings")
    return structuredClone(provider)
  }

  resolve(id: string, signal?: AbortSignal): Promise<{ provider: AgentProvider; config: AgentConfig }> {
    return this.#launch(this.get(id), signal)
  }

  /** Reuse the configured binary, login environment and scoped credentials for a non-ACP coordinator. */
  async coordinatorConfig(id: string, signal?: AbortSignal): Promise<AgentConfig> {
    const record = this.get(id)
    const { config } = await this.#launch(record, signal)
    if (!shellEnvironmentEnabled(record.inheritShellEnvironment)) return config
    const shell = await loadShellEnvironment(undefined, signal)
    return { ...config, env: commandEnvironment({ ...shell, ...config.env }, this.#commandDirectory) }
  }

  /**
   * Starts possibly unsaved settings and opens one session in an empty temporary
   * directory without sending a prompt, so a check costs no inference.
   */
  async test(input: AgentProviderInput): Promise<ProviderTestResult> {
    const { provider, config } = await this.#launch(providerInput(input))
    config.authentication = "existing"
    const cwd = await mkdtemp(join(tmpdir(), "df-provider-test-"))
    const connecting = provider.connect({ ...config, cwd }, { onUpdate() {} })
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${config.name} did not open a session within ${PROVIDER_TEST_TIMEOUT_MS / 1000} seconds`)), PROVIDER_TEST_TIMEOUT_MS)
    })
    try {
      const connection = await Promise.race([connecting, deadline])
      await Promise.race([connection.newSession({ cwd, mcpServers: [] }), deadline])
      const agent = connection.initialization.agentInfo
      return { agentName: agent?.title || agent?.name || config.name }
    } catch (error) {
      throw new Error(testFailure(error), { cause: error })
    } finally {
      clearTimeout(timer)
      await connecting.then(connection => connection.close(), () => {})
      await rm(cwd, { recursive: true, force: true })
    }
  }

  async #launch(record: AgentProviderInput, signal?: AbortSignal): Promise<{ provider: AgentProvider; config: AgentConfig }> {
    const template = AGENT_PROVIDER_TEMPLATES.find(template => template.id === record.template)!
    const plugin = getAgentPlugin(record.template)
    const inheritShell = shellEnvironmentEnabled(record.inheritShellEnvironment)
    const provider = (inheritShell ? this.#shellProviderByTemplate : this.#providerByTemplate)[record.template]
    let binaryPath = record.binaryPath
    if (!binaryPath && !plugin?.usesBundledDefaultBinary) {
      // Match probe discovery: PATH, provider searchDirectories, and Windows extensions.
      binaryPath = await this.#resolveBinary(record, { directory: this.#directory, signal })
        ?? template.defaultBinaryPath
    }
    return {
      provider,
      config: {
        name: record.name,
        binaryPath,
        env: inheritShell ? providerEnvironment(record, this.#directory)
          : commandEnvironment(providerEnvironment(record, this.#directory), this.#commandDirectory),
        ...(this.#commandDirectory ? { commandDirectory: this.#commandDirectory } : {}),
      },
    }
  }

  onChanged(listener: () => void): () => void {
    this.#listeners.add(listener)
    this.#watchDesktopRoutes()
    return () => {
      this.#listeners.delete(listener)
      if (!this.#listeners.size) this.#watchDesktopRoutes()
    }
  }

  #notify = () => {
    this.#revision = randomUUID()
    for (const listener of this.#listeners) listener()
  }

  // DSH edits its desktop overlay outside DeskFleet, including by atomic replacement.
  #watchDesktopRoutes(): void {
    const paths = new Set<string>()
    if (this.#listeners.size) for (const provider of this.#providers) {
      if (provider.template !== "deepseek-harness" || provider.binaryPath) continue
      const env = providerEnvironment(provider, this.#directory)
      if (env.DESKFLEET_DSH_DESKTOP_ROUTES === "1" && env.DSH_HOME) {
        paths.add(join(env.DSH_HOME, "profiles", "desktop", "cordis.patch.yml"))
        paths.add(join(env.DSH_HOME, "cordis.patch.yml"))
      }
    }
    for (const path of this.#desktopRouteFiles) if (!paths.has(path)) unwatchFile(path, this.#notify)
    for (const path of paths) if (!this.#desktopRouteFiles.has(path)) watchFile(path, { interval: 1500, persistent: false }, this.#notify)
    this.#desktopRouteFiles = paths
  }

  create(input: AgentProviderInput): Promise<AgentProviderConfig> {
    const provider = { id: randomUUID(), ...providerInput(input) }
    return this.#mutate(async () => {
      await this.#commit([...this.#providers, provider])
      return structuredClone(provider)
    })
  }

  update(id: string, changes: AgentProviderSettings): Promise<AgentProviderConfig> {
    const settings = providerSettings(changes)
    return this.#mutate(async () => {
      const previous = this.get(id)
      const provider = { id, template: previous.template, ...settings }
      await this.#commit(this.#providers.map(current => current.id === id ? provider : current))
      return structuredClone(provider)
    })
  }

  remove(id: string): Promise<void> {
    return this.#mutate(async () => {
      this.get(id)
      await this.#commit(this.#providers.filter(provider => provider.id !== id))
    })
  }

  #mutate<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.#queue.then(action)
    this.#queue = operation.catch(() => {})
    return operation
  }

  async #commit(providers: AgentProviderConfig[]): Promise<void> {
    await this.#save(providers)
    this.#providers = providers
    this.#watchDesktopRoutes()
    this.#notify()
  }

  async #save(providers: AgentProviderConfig[]): Promise<void> {
    const temporary = `${this.#path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify({ providers }, null, 2) + "\n", { mode: 0o600, flag: "wx" })
      await rename(temporary, this.#path)
    } finally { await rm(temporary, { force: true }) }
  }
}
