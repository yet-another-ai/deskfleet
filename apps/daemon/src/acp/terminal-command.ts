import { existsSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"

export interface TerminalCommand {
  command: string
  args: string[] | undefined
}

/**
 * ACP defines `command` as the program and `args` as its arguments. Some Agents
 * send one complete shell line in `command` and omit `args`, so the terminal
 * looks up the whole line as a program and fails with ENOENT.
 *
 * Run that form through the platform shell, which is what its author wrote it
 * for: quoting, `&&`, pipes and shell builtins stay the shell's job. The shell is
 * non-interactive and loads no profile, so it cannot change the session
 * environment behind the Agent's back.
 *
 * An explicit `args` array always wins, and a real program path — including one
 * that contains spaces — is left untouched.
 */
export function normalizeTerminalCommand(
  command: string,
  args: readonly string[] | undefined,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): TerminalCommand {
  const unchanged = { command, args: args ? [...args] : undefined }
  if (args?.length) return unchanged
  if (!/\s/u.test(command)) return unchanged
  if (existsSync(isAbsolute(command) ? command : resolve(cwd, command))) return unchanged

  // `/d` skips AutoRun commands and `/s` keeps the line's own quoting intact.
  return platform === "win32"
    ? { command: "cmd.exe", args: ["/d", "/s", "/c", command] }
    : { command: "/bin/sh", args: ["-c", command] }
}
