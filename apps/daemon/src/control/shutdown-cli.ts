import { readFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"
import type { DaemonDiscovery, ShutdownParams } from "@deskfleet/protocol/control"
import { DaemonClient } from "./client.ts"
import { daemonControlDirectory, daemonDiscoveryPath, readDaemonDiscovery } from "./discovery.ts"

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 2_147_483_647
const MAX_PROMPT_BYTES = 16 * 1024

export interface ShutdownCliOptions {
  program?: string
  defaultDirectory?: string
  extraHelpOptions?: readonly string[]
  log?: (line: string) => void
  isProcessAlive?: (pid: number) => boolean
}

export function parseShutdownCliArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      "auto-continue": { type: "boolean" },
      "continue-prompt": { type: "string" },
      wait: { type: "boolean" },
      timeout: { type: "string" },
      "if-running": { type: "boolean" },
      directory: { type: "string", short: "d" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) return { help: true as const }

  const timeoutMs = values.timeout === undefined ? DEFAULT_SHUTDOWN_TIMEOUT_MS : Number(values.timeout)
  if (values.timeout !== undefined && (!/^\d+$/u.test(values.timeout) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)) {
    throw new Error("--timeout must be a positive integer in milliseconds")
  }
  const continuePrompt = values["continue-prompt"]
  if (continuePrompt !== undefined && (!continuePrompt.trim() || Buffer.byteLength(continuePrompt) > MAX_PROMPT_BYTES)) {
    throw new Error("--continue-prompt must be non-empty and at most 16 KiB")
  }
  if (values.directory !== undefined && !values.directory.trim()) {
    throw new Error("--directory must not be empty")
  }
  return {
    help: false as const,
    autoContinue: Boolean(values["auto-continue"] || continuePrompt !== undefined),
    ...(continuePrompt !== undefined ? { continuePrompt } : {}),
    wait: Boolean(values.wait),
    timeoutMs,
    ifRunning: Boolean(values["if-running"]),
    ...(values.directory !== undefined ? { directory: values.directory } : {}),
  }
}

export function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM" }
}

function isNotRunning(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ECONNREFUSED")
}

async function discoveryStillOwned(directory: string, token: string): Promise<boolean> {
  try { return (JSON.parse(await readFile(daemonDiscoveryPath(directory), "utf8")) as { token?: unknown })?.token === token }
  catch { return false }
}

export async function waitForDaemonExit(
  directory: string,
  discovery: DaemonDiscovery,
  deadline: number,
  checkAlive: (pid: number) => boolean = isProcessAlive,
): Promise<void> {
  const pid = discovery.pid !== undefined && discovery.pid !== process.pid ? discovery.pid : undefined
  for (;;) {
    if (!await discoveryStillOwned(directory, discovery.token) && (pid === undefined || !checkAlive(pid))) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error("Timed out waiting for DeskFleet daemon to exit")
    await delay(Math.min(50, remaining))
  }
}

export async function runShutdownCli(args: string[], options: ShutdownCliOptions = {}): Promise<void> {
  const parsed = parseShutdownCliArgs(args)
  if (parsed.help) {
    const program = options.program ?? "deskfleet-daemon"
    ;(options.log ?? console.log)([
      `Usage: ${program} shutdown [options]`,
      "",
      "Options:",
      "  --auto-continue               Interrupt running sessions and queue them to continue on next start",
      "  --continue-prompt <text>      Custom continuation prompt (implies --auto-continue)",
      "  --wait                        Wait until the daemon discovery file and host process have exited",
      `  --timeout <ms>                Timeout in milliseconds for shutdown and --wait (default: ${DEFAULT_SHUTDOWN_TIMEOUT_MS})`,
      "  --if-running                  Exit with status 0 if no daemon is running",
      "  --directory <path>, -d <path> Override daemon control directory containing daemon.json",
      ...(options.extraHelpOptions ?? []),
      "  --help, -h                    Show this help message",
    ].join("\n"))
    return
  }

  const directory = parsed.directory ?? options.defaultDirectory ?? daemonControlDirectory()
  const deadline = Date.now() + parsed.timeoutMs
  const remaining = () => {
    const ms = deadline - Date.now()
    if (ms <= 0) throw new Error("Timed out waiting for DeskFleet daemon to shut down")
    return ms
  }

  let discovery: DaemonDiscovery
  let client: DaemonClient
  try {
    discovery = await readDaemonDiscovery(directory)
    client = await DaemonClient.connect(() => {}, () => {}, directory, { timeoutMs: remaining() })
  } catch (error) {
    if (isNotRunning(error)) {
      if (parsed.ifRunning) return
      throw new Error("No running DeskFleet daemon found")
    }
    throw error
  }

  const params: ShutdownParams = parsed.autoContinue
    ? { autoContinue: true, ...(parsed.continuePrompt !== undefined ? { continuePrompt: parsed.continuePrompt } : {}) }
    : {}
  try { await client.call("shutdown", params, { timeoutMs: remaining() }) }
  finally { client.close() }

  if (parsed.wait) await waitForDaemonExit(directory, discovery, deadline, options.isProcessAlive)
}
