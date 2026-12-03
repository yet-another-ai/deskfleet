import { parseArgs } from "node:util"
import { configureExternalDeepSeekHarness } from "@deskfleet/agent-deepseek-harness"
import { nativeInfo } from "@deskfleet/native"
import { startDaemon } from "./daemon.ts"
import { daemonControlDirectory } from "./control/discovery.ts"
import { runAgent } from "./agent/cli.ts"
import { bundledAdapter, configureAdapterHost } from "./acp/adapters.ts"
import { runMachineCli } from "./machine/cli.ts"
import { runSettingsCli } from "./machine/settings-cli.ts"
import { ICAT_ARGUMENT, runIcat } from "./terminals/images.ts"
import { ASKPASS_ARGUMENT, runAskpass } from "./terminals/askpass.ts"

interface DaemonCliRuntime {
  name: "node" | "bun"
  version: string
}

export function runDaemonCli(runtime: DaemonCliRuntime, args: string[]): void {
  configureAdapterHost({ command: process.execPath, args })
  configureExternalDeepSeekHarness()
  void main(runtime).catch(fail)
}

function fail(error: unknown) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}

async function main(runtime: DaemonCliRuntime) {
  if (process.argv[2] === ICAT_ARGUMENT) {
    process.exitCode = await runIcat(process.argv.slice(3))
    return
  }
  if (process.argv[2] === ASKPASS_ARGUMENT) {
    process.exitCode = await runAskpass(process.argv.slice(3), { output: process.stdout, error: process.stderr })
    return
  }
  const adapter = bundledAdapter(process.argv.slice(2, 3))
  if (adapter) {
    await adapter()
    return
  }
  if (process.argv[2] === "agent") {
    await runAgent(process.argv.slice(3))
    return
  }
  if (process.argv[2] === "status" || process.argv[2] === "prepare-enrollment" || process.argv[2] === "enroll") {
    await runMachineCli(process.argv[2], process.argv.slice(3))
    return
  }
  if (process.argv[2] === "settings") {
    await runSettingsCli(process.argv.slice(3))
    return
  }
  const { values } = parseArgs({
    options: {
      info: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      port: { type: "string", default: "0" },
    },
  })
  if (values.help) {
    console.log("Usage: deskfleet-daemon [--port <0-65535>] [--info] [--help]")
    console.log("       deskfleet-daemon agent <codex|claude-code|cursor|grok|pi|omp|codebuddy|deepseek-harness|antigravity> --help")
    console.log("       deskfleet-daemon status")
    console.log("       deskfleet-daemon prepare-enrollment --server-url URL --team-id ID")
    console.log("       deskfleet-daemon enroll --server-url <https://backend> < machine-credentials.json")
    console.log("       deskfleet-daemon settings [get [key] | set <key> <value> | reset <key>]")
    return
  }
  if (values.info) {
    console.log(JSON.stringify({
      native: nativeInfo(),
      runtime,
    }))
    return
  }
  const port = Number(values.port)
  if (!/^\d+$/.test(values.port) || port > 65535) {
    throw new Error("--port must be an integer from 0 to 65535")
  }

  const daemon = await startDaemon(port, { controlDirectory: daemonControlDirectory() })
  const shutdown = () => { void daemon.close() }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
  console.log(JSON.stringify({ event: "ready", address: daemon.address }))
  try {
    await daemon.closed
  } finally {
    process.off("SIGINT", shutdown)
    process.off("SIGTERM", shutdown)
  }
}
