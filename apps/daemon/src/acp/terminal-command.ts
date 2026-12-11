import { existsSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { split } from "shlex"

export interface TerminalCommand {
  command: string
  args: string[] | undefined
}

/**
 * ACP defines `command` as the program and `args` as its arguments. Grok 1.0.106
 * sends one complete shell command line in `command` and omits `args`, so the
 * terminal would look up the whole line as a program and fail with ENOENT.
 * Split that form back into a program and arguments, and leave a real program
 * path — including one that contains spaces — untouched.
 */
export function normalizeTerminalCommand(
  command: string,
  args: readonly string[] | undefined,
  cwd: string,
): TerminalCommand {
  const unchanged = { command, args: args ? [...args] : undefined }
  if (args?.length) return unchanged
  if (!/\s/u.test(command)) return unchanged
  if (existsSync(isAbsolute(command) ? command : resolve(cwd, command))) return unchanged

  let words: string[]
  try { words = split(command) }
  // An unbalanced quote means the value is not a command line we can split.
  catch { return unchanged }
  if (words.length < 2) return unchanged
  return { command: words[0]!, args: words.slice(1) }
}
