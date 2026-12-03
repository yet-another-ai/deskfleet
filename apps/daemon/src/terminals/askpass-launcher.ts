import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { hostedProcess } from "../acp/adapter-host.ts"
import { ASKPASS_ARGUMENT } from "./askpass.ts"

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function batchQuote(value: string): string {
  return `"${value.replaceAll("%", "%%")}"`
}

/**
 * A real executable, because `SSH_ASKPASS`, `SUDO_ASKPASS`, and `GIT_ASKPASS`
 * take a program path, not a shell string. The prompt arrives as argv.
 */
export function askpassLauncher(command: string, args: string[], platform: NodeJS.Platform): string {
  if (platform === "win32") {
    const argv = [command, ...args].map(batchQuote).join(" ")
    return ["@echo off", "setlocal DisableDelayedExpansion", `${argv} %*`, ""].join("\r\n")
  }
  return `#!/bin/sh\nexec ${[command, ...args].map(shellQuote).join(" ")} "$@"\n`
}

/** Writes the helper next to the other terminal helpers and returns its path. */
export async function writeAskpassHelper(historyDirectory: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  // The leading dot keeps helper files outside the terminal history namespace.
  const directory = join(historyDirectory, ".shell-bin")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, platform === "win32" ? "deskfleet-askpass.cmd" : "deskfleet-askpass")
  const host = hostedProcess(ASKPASS_ARGUMENT)
  await writeFile(path, askpassLauncher(host.command, host.args ?? [], platform), { mode: 0o700 })
  if (platform !== "win32") await chmod(path, 0o700)
  return path
}
