import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { runShutdownCli, type ShutdownCliOptions } from "@deskfleet/daemon/shutdown-cli"

/** Matches `join(app.getPath("userData"), "daemon")` without importing Electron. */
export function defaultDesktopDaemonDirectory(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", "deskfleet", "daemon")
  if (platform === "win32") {
    return join(env.APPDATA && isAbsolute(env.APPDATA) ? env.APPDATA : join(home, "AppData", "Roaming"), "deskfleet", "daemon")
  }
  return join(env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, ".config"), "deskfleet", "daemon")
}

export function extractDesktopShutdownArgs(
  argv: readonly string[],
  options: { runAsNode: boolean; defaultApp: boolean },
): string[] | null {
  const start = options.runAsNode || options.defaultApp ? 2 : 1
  if (argv[start] === "shutdown") return argv.slice(start + 1)
  if (argv[start]?.startsWith("--user-data-dir=") && argv[start + 1] === "shutdown") {
    return [argv[start]!, ...argv.slice(start + 2)]
  }
  if (argv[start] === "--user-data-dir" && argv[start + 2] === "shutdown") {
    return [argv[start]!, argv[start + 1]!, ...argv.slice(start + 3)]
  }
  return null
}

function takeUserDataDir(args: readonly string[]): { userDataDir?: string; rest: string[] } {
  let userDataDir: string | undefined
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--user-data-dir" || arg.startsWith("--user-data-dir=")) {
      const value = arg === "--user-data-dir" ? args[++i] : arg.slice("--user-data-dir=".length)
      if (!value?.trim()) throw new Error("--user-data-dir requires a non-empty path")
      userDataDir = value
      continue
    }
    rest.push(arg)
  }
  return { ...(userDataDir !== undefined ? { userDataDir } : {}), rest }
}

export async function runDesktopShutdownCli(
  args: readonly string[],
  options: Pick<ShutdownCliOptions, "log" | "isProcessAlive"> & {
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    home?: string
    errorLog?: (line: string) => void
  } = {},
): Promise<number> {
  try {
    const { userDataDir, rest } = takeUserDataDir(args)
    await runShutdownCli(rest, {
      ...options,
      program: "deskfleet",
      defaultDirectory: userDataDir ? join(userDataDir, "daemon") : defaultDesktopDaemonDirectory(options.platform, options.env, options.home),
      extraHelpOptions: ["  --user-data-dir <path>        Target a specific Desktop Electron userData profile"],
    })
    return 0
  } catch (error) {
    ;(options.errorLog ?? console.error)(error instanceof Error ? error.message : String(error))
    return 1
  }
}
