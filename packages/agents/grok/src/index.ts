import * as acp from "@agentclientprotocol/sdk/unstable"
import {
  connectAcpProcess, extractSemverVersion, isRecord, launchProviderCommand, resolveBashScriptInstaller,
  resolveStandardUrlInstaller, supportsAutoInstallPlatform, UNSUPPORTED_INSTALL_PLATFORM_MESSAGE,
  type AcpExtension, type AcpSubagentAnnouncement, type AgentConfig, type AgentProcess, type AgentProvider, type AgentProviderPlugin,
  type ProviderProbeResult, type ProviderSetupContext,
} from "@deskfleet/agent-core"
import { GROK_SESSION_CONFIG_META_KEY } from "@deskfleet/protocol/agents/grok"
import {
  answerGrokQuestion, GROK_ASK_USER_QUESTION_ALIAS, GROK_ASK_USER_QUESTION_METHOD, grokPlanInterview, grokPlanOutcome,
} from "./questions.ts"

export {
  answerGrokQuestion, GROK_ASK_USER_QUESTION_ALIAS, GROK_ASK_USER_QUESTION_METHOD,
  GROK_SESSION_CONFIG_META_KEY, grokPlanInterview, grokPlanOutcome,
}

/** Grok CLI starts its ACP server with these arguments. */
export const GROK_ACP_ARGUMENTS = ["agent", "stdio"] as const
/** Advertised when `XAI_API_KEY` is available to the legacy CLI. */
export const GROK_API_KEY_METHOD = "xai.api_key"
/** Advertised after the legacy `grok login` has cached a session token. */
export const GROK_CACHED_TOKEN_METHOD = "cached_token"
/** Grok announces child sessions on this notification instead of ACP `subagent_update`. */
export const GROK_SESSION_NOTIFICATION_METHOD = "_x.ai/session_notification"
/** Unified Grok 2.x carries the same announcements on this method. */
export const GROK_SESSION_UPDATE_METHOD = "_x.ai/session/update"

const GROK_UNIFIED_VERSION_FEED = "https://x.ai/cli/unified/latest"
const GROK_UNIFIED_WINDOWS_VERSION_FEED = "https://x.ai/cli/unified/latest-windows"
const GROK_UNIFIED_INSTALL_SCRIPT = "https://x.ai/cli/unified/install.sh"
const GROK_UNIFIED_WINDOWS_INSTALL_SCRIPT = "https://x.ai/cli/unified/install.ps1"

/** Maps Grok's `subagent_spawned` update onto the ACP child-session association. */
export function grokSubagentAnnouncement(params: unknown): AcpSubagentAnnouncement | undefined {
  if (!isRecord(params) || typeof params.sessionId !== "string") return
  const update = isRecord(params.update) ? params.update : undefined
  if (!update || update.sessionUpdate !== "subagent_spawned") return
  const childSessionId = update.child_session_id
  if (typeof childSessionId !== "string" || !childSessionId || childSessionId === params.sessionId) return
  return { parentSessionId: params.sessionId, childSessionId }
}

export function grokProcess(config: AgentConfig): AgentProcess {
  return launchProviderCommand(config.binaryPath || "grok", [...GROK_ACP_ARGUMENTS], {
    ...config.env,
    // A complete terminal line reaches the daemon on Windows, where it runs under
    // cmd.exe (apps/daemon/src/acp/terminal-command.ts). Tell Grok to write that
    // dialect instead of guessing from its own host detection.
    ...(process.platform === "win32" && config.env?.GROK_SHELL === undefined ? { GROK_SHELL: "cmd" } : {}),
  })
}

function hasNonTerminalAuthMethod(initialization: acp.InitializeResponse, id: string): boolean {
  const method = initialization.authMethods?.find(item => item.id === id)
  return !!method && !("type" in method && method.type === "terminal")
}

/**
 * Completes the handshake from the legacy Grok ACP example.
 * `xai.api_key` wins when that variable is set and the CLI advertises it.
 * Otherwise a cached login is used. Interactive methods such as browser login
 * are not passed to `authenticate`.
 */
export async function authenticateGrok(
  initialization: acp.InitializeResponse,
  agent: acp.ClientContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const methodId = env.XAI_API_KEY && hasNonTerminalAuthMethod(initialization, GROK_API_KEY_METHOD)
    ? GROK_API_KEY_METHOD
    : hasNonTerminalAuthMethod(initialization, GROK_CACHED_TOKEN_METHOD)
      ? GROK_CACHED_TOKEN_METHOD
      : undefined
  if (!methodId) throw new Error("Run `grok login` first, or set XAI_API_KEY.")
  await agent.request(acp.methods.agent.authenticate, { methodId, _meta: { headless: true } })
}

/** Registers Grok's `x.ai/sessionConfig` metadata key, subagent announcements and question request handlers on an ACP connection. */
export function createGrokExtension(): AcpExtension {
  return {
    sessionConfigMetaKeys: [GROK_SESSION_CONFIG_META_KEY],
    subagentAnnouncements: {
      [GROK_SESSION_NOTIFICATION_METHOD]: grokSubagentAnnouncement,
      [GROK_SESSION_UPDATE_METHOD]: grokSubagentAnnouncement,
    },
    requestsRequireElicitation: true,
    requests: {
      [GROK_ASK_USER_QUESTION_METHOD]: (params, signal, ctx) => answerGrokQuestion(params, ctx.requestElicitation!, signal),
      [GROK_ASK_USER_QUESTION_ALIAS]: (params, signal, ctx) => answerGrokQuestion(params, ctx.requestElicitation!, signal),
    },
  }
}

/** Launches the installed legacy Grok CLI directly. It speaks ACP; no adapter process is required. */
export const grokProvider: AgentProvider = {
  id: "grok",
  connect(config, client) {
    return connectAcpProcess(grokProcess(config), client, {
      afterInitialize: (initialization, agent) => authenticateGrok(initialization, agent, { ...process.env, ...config.env }),
      extensions: [createGrokExtension()],
    })
  },
}

/**
 * Launches the installed unified Grok Build CLI directly. It speaks ACP; no
 * adapter process is required. The CLI advertises only `grok.com`, whose
 * `authenticate` call starts Cursor sign-in and blocks headlessly. Cached
 * credentials from `grok login --device-auth` must already exist, so this
 * provider never calls `authenticate`; a signed-out session/new reports auth
 * required and setup offers the login terminal.
 */
export const grokUnifiedProvider: AgentProvider = {
  id: "grok-unified",
  connect(config, client) {
    return connectAcpProcess(grokProcess(config), client, { extensions: [createGrokExtension()] })
  },
}

/** Reads the major version from a `grok --version` line. */
function grokMajorVersion(value: string): number | undefined {
  const version = extractSemverVersion(value)
  return version ? Number(version.split(".", 1)[0]) : undefined
}

/** Both CLI lines install as `grok`; reject a discovered executable from the other line. */
function rejectOtherGrokLine(value: string, expected: "legacy" | "unified"): string | undefined {
  const major = grokMajorVersion(value)
  if (major === undefined) return undefined
  if (expected === "legacy" && major >= 2) {
    return "This executable is the unified Grok CLI (2.x). Add a Grok (Unified) provider instead."
  }
  if (expected === "unified" && major < 2) {
    return "This executable is the legacy Grok CLI (1.x). Install Grok Build 2.x from the unified channel, or add the Grok provider instead."
  }
  return undefined
}

function grokLogin(binary: string | undefined, ctx: ProviderSetupContext): AgentProcess {
  if (!binary) throw new Error("Install or select the provider executable before signing in.")
  // The documented headless sign-in path is the same for both CLI lines.
  return launchProviderCommand(binary, ["login", "--device-auth"], ctx.env, ctx.platform)
}

const GROK_WHOAMI_TIMEOUT_MS = 3_000

/** Reads the unified CLI's local credential state without starting sign-in. */
async function grokUnifiedAuth(binary: string, ctx: ProviderSetupContext): Promise<ProviderProbeResult["auth"]> {
  try {
    const result = await ctx.run(binary, ["whoami", "--format", "json"], ctx.env, ctx.home, GROK_WHOAMI_TIMEOUT_MS)
    if (result.code !== 0) return "unknown"
    const value: unknown = JSON.parse(result.stdout)
    if (!isRecord(value)) return "unknown"
    if (value.isAuthenticated === true) return "authenticated"
    if (value.status === "unauthenticated" || value.isAuthenticated === false) return "unauthenticated"
  } catch {
    // Older builds may lack whoami; an unavailable check is not proof of a signed-out account.
  }
  return "unknown"
}

const grokSearchDirectories = (ctx: ProviderSetupContext): string[] => [ctx.path.join(ctx.home, ".grok", "bin")]

/** Both CLI lines name `grok`, and some builds print only a version. */
const GROK_IDENTITY_PATTERN = /\bgrok\b|^\s*\d+\.\d+\.\d+/iu

export const grokPlugin: AgentProviderPlugin<"grok"> = {
  id: "grok",
  template: { id: "grok", name: "Grok", defaultBinaryPath: "grok" },
  provider: grokProvider,
  setup: {
    prioritySearchDirectories: ctx => ctx.env.GROK_BIN_DIR ? [ctx.env.GROK_BIN_DIR] : [],
    searchDirectories: grokSearchDirectories,
    identityPattern: GROK_IDENTITY_PATTERN,
    validateVersion: value => rejectOtherGrokLine(value, "legacy"),
    async resolveInstaller(ctx) {
      if (!supportsAutoInstallPlatform(ctx)) return UNSUPPORTED_INSTALL_PLATFORM_MESSAGE
      // Grok's native Windows installer runs under Git for Windows / MSYS2 Bash, not PowerShell or WSL.
      return resolveBashScriptInstaller(ctx, "curl -fsSL 'https://x.ai/cli/install.sh' | bash", {
        windowsGitBash: true,
        missingMessage: ctx.platform === "win32"
          ? "Git for Windows is required to install Grok."
          : "Bash is required to run the official installer.",
      })
    },
    nonInteractiveInstaller(launch, ctx) {
      // Grok always runs under Bash, never PowerShell, so do not prepend PowerShell flags on win32.
      return { ...launch, env: ctx.env }
    },
    resolveLogin(binary, _input, _probeResult, ctx) {
      return grokLogin(binary, ctx)
    },
  },
  update: {
    versionSource: () => ({
      url: "https://x.ai/cli/stable",
      parse: body => extractSemverVersion(body),
    }),
  },
}

export const grokUnifiedPlugin: AgentProviderPlugin<"grok-unified"> = {
  id: "grok-unified",
  template: { id: "grok-unified", name: "Grok (Unified)", defaultBinaryPath: "grok" },
  provider: grokUnifiedProvider,
  setup: {
    prioritySearchDirectories: ctx => ctx.env.GROK_HOME ? [ctx.path.join(ctx.env.GROK_HOME, "bin")] : [],
    searchDirectories: grokSearchDirectories,
    identityPattern: GROK_IDENTITY_PATTERN,
    validateVersion: value => rejectOtherGrokLine(value, "unified"),
    checkAuth: grokUnifiedAuth,
    resolveInstaller: ctx => resolveStandardUrlInstaller(ctx, {
      unixUrl: GROK_UNIFIED_INSTALL_SCRIPT,
      windowsUrl: GROK_UNIFIED_WINDOWS_INSTALL_SCRIPT,
    }),
    resolveLogin(binary, _input, _probeResult, ctx) {
      return grokLogin(binary, ctx)
    },
  },
  update: {
    versionSource: (platform) => ({
      // Windows builds are published after the platform-neutral feed advances.
      url: platform === "win32" ? GROK_UNIFIED_WINDOWS_VERSION_FEED : GROK_UNIFIED_VERSION_FEED,
      parse: body => extractSemverVersion(body),
    }),
  },
}
