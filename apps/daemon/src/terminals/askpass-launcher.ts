import { windowsAskpassLauncher } from "@deskfleet/native"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { type AskpassVariable } from "./askpass-chain.ts"
import { join } from "node:path"
import { hostedProcess } from "../acp/adapter-host.ts"
import { ASKPASS_ARGUMENT } from "./askpass.ts"

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function askpassLauncher(command: string, args: string[], electron = false): string {
  return `#!/bin/sh\nexec ${electron ? "env ELECTRON_RUN_AS_NODE=1 " : ""}${[command, ...args].map(shellQuote).join(" ")} "$@"\n`
}

/** Writes the helper next to the other terminal helpers and returns its path. */
export async function writeAskpassHelper(historyDirectory: string, variable: AskpassVariable, platform: NodeJS.Platform = process.platform): Promise<string> {
  // The leading dot keeps helper files outside the terminal history namespace.
  const directory = join(historyDirectory, ".shell-bin")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, variable.toLowerCase() + (platform === "win32" ? ".exe" : ""))
  const host = hostedProcess(ASKPASS_ARGUMENT)
  const contents = platform === "win32" ? windowsAskpassLauncher()
    : Buffer.from(askpassLauncher(host.command, [...host.args ?? [], variable], host.env?.ELECTRON_RUN_AS_NODE === "1"))
  if ((await readFile(path).catch(() => undefined))?.equals(contents)) return path
  const temp = path + "." + randomUUID()
  try {
    await writeFile(temp, contents, { mode: 0o700 })
    await rename(temp, path)
  } finally { await rm(temp, { force: true }) }
  return path
}

export function windowsAskpassEnvironment(): Record<string, string> {
  const host = hostedProcess(ASKPASS_ARGUMENT)
  const args = host.args ?? []
  if (args.at(-1) !== ASKPASS_ARGUMENT) throw new Error("Missing askpass dispatch argument")
  return {
    DESKFLEET_ASKPASS_ELECTRON: host.env?.ELECTRON_RUN_AS_NODE ?? "",
    DESKFLEET_ASKPASS_HOST_ARG_COUNT: String(args.length - 1),
    DESKFLEET_ASKPASS_HOST: host.command,
    ...Object.fromEntries(args.slice(0, -1).map((arg, i) => [`DESKFLEET_ASKPASS_HOST_ARG_${i}`, arg])),
  }
}
