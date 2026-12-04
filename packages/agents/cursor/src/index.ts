import * as acp from "@agentclientprotocol/sdk/unstable"
import {
  connectAcpProcess, extractSemverVersion, launchProviderCommand, resolveStandardUrlInstaller,
  type AcpExtension, type AgentConfig, type AgentProcess, type AgentProvider, type AgentProviderPlugin,
} from "@deskfleet/agent-core"
import { CURSOR_NOTIFICATION_METHODS, CursorNotifications } from "./notifications.ts"
import { answerCursorCreatePlan, CURSOR_CREATE_PLAN_METHOD, cursorPlanApproval, type CursorPlanApproval, type CursorPlanTodo } from "./plans.ts"
import { answerCursorQuestion, CURSOR_ASK_QUESTION_METHOD } from "./questions.ts"

export {
  answerCursorCreatePlan, answerCursorQuestion, CURSOR_ASK_QUESTION_METHOD, CURSOR_CREATE_PLAN_METHOD,
  CURSOR_NOTIFICATION_METHODS, CursorNotifications, cursorPlanApproval, type CursorPlanApproval, type CursorPlanTodo,
}

/** Cursor CLI starts its ACP server with this subcommand. Root flags, when used, must precede it. */
export const CURSOR_ACP_ARGUMENT = "acp"
/** Auth method Cursor advertises during ACP initialization. */
export const CURSOR_AUTH_METHOD = "cursor_login"
/**
 * Discovery names for the Cursor ACP CLI outside Cursor.
 * `cursor-agent` and `agent` remain first; `grok` is the Grok Build 2.x unified CLI alias
 * (`grok acp`). `grok-build` is the desktop app launcher, not an ACP entry point.
 */
export const CURSOR_DEFAULT_COMMANDS = ["cursor-agent", "agent", "grok"] as const
/**
 * Classic Cursor CLIs mention "cursor"; the unified Grok Build CLI reports `grok 2.x …`.
 * Legacy Grok 0.x/1.x must stay rejected so DeskFleet does not treat `grok agent stdio` as Cursor ACP.
 */
export const CURSOR_IDENTITY_PATTERN = /\bcursor\b|\bgrok\s+2\./iu

const CURSOR_VERSION = /(?:^|[^0-9A-Za-z.])(\d{4}\.\d{1,2}\.\d{1,2}-[0-9A-Za-z._-]+)(?![0-9A-Za-z._-])/u
const CURSOR_DATE_HASH_VERSION = /^\d{4}\.\d{1,2}\.\d{1,2}-[0-9A-Za-z._-]+$/u
const CURSOR_DOWNLOAD_VERSION = /downloads\.cursor\.com\/(?:lab|versions)\/(\d{4}\.\d{1,2}\.\d{1,2}-[0-9A-Za-z._-]+)/u
const CURSOR_WINDOWS_VERSION = /\$version\s*=\s*['"](\d{4}\.\d{1,2}\.\d{1,2}-[0-9A-Za-z._-]+)['"]/u
const VERSION_COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" })

/** Cursor CLI date-hash builds only; unified Grok Build SemVer is a different channel. */
export function isCursorDateHashVersion(version: string): boolean {
  return CURSOR_DATE_HASH_VERSION.test(version)
}

export function cursorProcess(config: AgentConfig): AgentProcess {
  // Cursor ACP reads project skills, rules, and subagents from this process
  // directory. The session/new cwd selects file tools and does not replace it.
  // Launch still uses `acp` for Cursor and for the Grok Build unified CLI alias.
  return {
    ...launchProviderCommand(config.binaryPath || "agent", [CURSOR_ACP_ARGUMENT], config.env),
    ...(config.cwd ? { cwd: config.cwd } : {}),
  }
}

/**
 * Completes Cursor's documented handshake when it advertises `cursor_login`.
 * Terminal auth is a separate interactive program and is not passed to `authenticate`.
 * A missing method means the CLI did not ask for this login step.
 */
export async function authenticateCursor(initialization: acp.InitializeResponse, agent: acp.ClientContext): Promise<void> {
  const method = initialization.authMethods?.find(item => item.id === CURSOR_AUTH_METHOD)
  if (!method || ("type" in method && method.type === "terminal")) return
  await agent.request(acp.methods.agent.authenticate, { methodId: CURSOR_AUTH_METHOD })
}

/** Registers Cursor's vendor notifications (`cursor/*`), plan approval, and question requests on an ACP connection. */
export function createCursorExtension(): AcpExtension {
  const notifications = new CursorNotifications()
  return {
    notifications: Object.fromEntries(CURSOR_NOTIFICATION_METHODS.map(method => [
      method,
      async (params, ctx) => {
        const sessionId = ctx.getSessionId()
        if (!sessionId || method === "cursor/update_todos" && !ctx.capabilities?.plans) return
        const notification = notifications.update(method, params, sessionId, ctx.cwd)
        if (notification) await ctx.onUpdate(notification)
      },
    ])),
    requestsRequireElicitation: true,
    requests: {
      [CURSOR_ASK_QUESTION_METHOD]: (params, signal, ctx) =>
        answerCursorQuestion(params, ctx.getSessionId(), ctx.requestElicitation!, signal),
      [CURSOR_CREATE_PLAN_METHOD]: (params, signal, ctx) =>
        answerCursorCreatePlan(params, ctx.getSessionId(), ctx.requestElicitation!, signal),
    },
  }
}

/** Launches the installed Cursor CLI directly. It speaks ACP; no adapter process is required. */
export const cursorProvider: AgentProvider = {
  id: "cursor",
  connect(config, client) {
    // cursor_login starts browser auth when credentials have expired. Cursor's
    // session/new also accepts credentials loaded at startup, without that call.
    return connectAcpProcess(cursorProcess(config), client, {
      ...(config.authentication === "existing" ? {} : { afterInitialize: authenticateCursor }),
      // Without this, Cursor folds reasoning into one variant id per model and advertises no effort control.
      clientCapabilities: { _meta: { parameterizedModelPicker: true } },
      extensions: [createCursorExtension()],
    })
  },
}

function splitCursorDate(version: string): string {
  const dash = version.indexOf("-")
  return dash < 0 ? version : version.slice(0, dash)
}

export const cursorPlugin: AgentProviderPlugin<"cursor"> = {
  id: "cursor",
  template: { id: "cursor", name: "Cursor", defaultBinaryPath: "agent" },
  provider: cursorProvider,
  setup: {
    defaultCommands: CURSOR_DEFAULT_COMMANDS,
    searchDirectories(ctx) {
      // Unified installs keep binaries under ~/.grok/bin; Windows also keeps legacy cursor-agent layouts.
      const dirs = [ctx.path.join(ctx.home, ".grok", "bin")]
      if (ctx.platform === "win32") {
        const local = ctx.env.LOCALAPPDATA ?? ctx.path.join(ctx.home, "AppData", "Local")
        dirs.push(ctx.path.join(local, "cursor-agent"))
      }
      return dirs
    },
    identityPattern: CURSOR_IDENTITY_PATTERN,
    async checkAuth(binary, ctx) {
      try {
        // Cursor CLI `status` remains the probe; Grok Build compatibility also exposes `whoami`.
        const result = await ctx.run(binary, ["status", "--format", "json"], ctx.env, ctx.home)
        const value: unknown = JSON.parse(result.stdout)
        if (value && typeof value === "object") {
          const loggedIn = (value as { isAuthenticated?: unknown }).isAuthenticated
          if (typeof loggedIn === "boolean") return loggedIn ? "authenticated" : "unauthenticated"
        }
      } catch { /* Old CLIs and unavailable status endpoints cannot establish authentication. */ }
      return "unknown"
    },
    resolveInstaller: ctx => resolveStandardUrlInstaller(ctx, {
      // Keep the Cursor install URLs: they still provision a CLI that answers `acp`.
      // Unified Grok Build installs remain available via the separate Grok template / x.ai script.
      unixUrl: "https://cursor.com/install",
      unixShell: "bash",
      windowsUrl: "https://cursor.com/install?win32=true",
    }),
    resolveLogin(binary, _input, _probeResult, ctx) {
      if (!binary) throw new Error("Install or select the provider executable before signing in.")
      return launchProviderCommand(binary, ["login"], { ...ctx.env, NO_OPEN_BROWSER: "1" }, ctx.platform)
    },
  },
  update: {
    versionSource: platform => ({
      url: platform === "win32" ? "https://cursor.com/install?win32=true" : "https://cursor.com/install",
      parse: body => CURSOR_DOWNLOAD_VERSION.exec(body)?.[1] ?? CURSOR_WINDOWS_VERSION.exec(body)?.[1],
    }),
    extractVersion(cleaned) {
      return CURSOR_VERSION.exec(cleaned)?.[1] ?? extractSemverVersion(cleaned)
    },
    compareVersions(current, latest) {
      // Do not order unified SemVer against Cursor date-hash feeds; they are different channels.
      if (!isCursorDateHashVersion(current) || !isCursorDateHashVersion(latest)) return 0
      return VERSION_COLLATOR.compare(splitCursorDate(current), splitCursorDate(latest))
    },
    isVersionNewer(current, latest) {
      if (current === latest) return false
      // Unified Grok Build reports SemVer (e.g. 2.0.9). cursor.com still publishes date-hash
      // builds; treating 2.0.9 as older than 2026.* would keep an update available and then
      // stop sessions for an install that cannot move onto that channel.
      if (!isCursorDateHashVersion(current) || !isCursorDateHashVersion(latest)) return false
      const diff = VERSION_COLLATOR.compare(splitCursorDate(current), splitCursorDate(latest))
      // Cursor builds share a date and differ only by commit hash.
      return diff <= 0
    },
  },
}
