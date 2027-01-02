import { parseArgs } from "node:util"
import { ICAT_ARGUMENT, runIcat } from "./terminals/images.ts"
import { ASKPASS_ARGUMENT, runAskpass } from "./terminals/askpass.ts"

interface DaemonCliRuntime {
  name: "node" | "bun"
  version: string
}

export function runDaemonCli(runtime: DaemonCliRuntime, args: string[]): void {
  void main(runtime, args).catch(fail)
}

function fail(error: unknown) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}

async function main(runtime: DaemonCliRuntime, args: string[]) {
  if (process.argv[2] === ICAT_ARGUMENT) {
    process.exitCode = await runIcat(process.argv.slice(3))
    return
  }
  if (process.argv[2] === ASKPASS_ARGUMENT) {
    process.exitCode = await runAskpass(process.argv.slice(3), { output: process.stdout, error: process.stderr })
    return
  }
  if (process.argv[2] === "shutdown") {
    const { runShutdownCli } = await import("./control/shutdown-cli.ts")
    await runShutdownCli(process.argv.slice(3))
    return
  }
  const { bundledAdapter, configureAdapterHost } = await import("./acp/adapters.ts")
  const { configureExternalDeepSeekHarness } = await import("@deskfleet/agent-deepseek-harness")
  configureAdapterHost({ command: process.execPath, args })
  configureExternalDeepSeekHarness()
  const adapter = bundledAdapter(process.argv.slice(2, 3))
  if (adapter) {
    await adapter()
    return
  }
  if (process.argv[2] === "agent") {
    const { runAgent } = await import("./agent/cli.ts")
    await runAgent(process.argv.slice(3))
    return
  }
  if (process.argv[2] === "status" || process.argv[2] === "prepare-enrollment" || process.argv[2] === "enroll") {
    const { runMachineCli } = await import("./machine/cli.ts")
    await runMachineCli(process.argv[2], process.argv.slice(3))
    return
  }
  if (process.argv[2] === "login") {
    const { runLoginCli } = await import("./machine/auth-cli.ts")
    await runLoginCli(process.argv.slice(3))
    return
  }
  if (process.argv[2] === "logout") {
    const { runLogoutCli } = await import("./machine/auth-cli.ts")
    await runLogoutCli(process.argv.slice(3))
    return
  }
  if (process.argv[2] === "settings") {
    const { runSettingsCli } = await import("./machine/settings-cli.ts")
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
    console.log("       deskfleet-daemon agent <codex|claude-code|cursor|grok|grok-unified|pi|omp|codebuddy|deepseek-harness|antigravity> --help")
    console.log("       deskfleet-daemon status")
    console.log("       deskfleet-daemon prepare-enrollment --server-url URL --team-id ID")
    console.log("       deskfleet-daemon enroll --server-url <https://backend> < machine-credentials.json")
    console.log("       deskfleet-daemon login [--server-url <https://backend>]")
    console.log("       deskfleet-daemon logout")
    console.log("       deskfleet-daemon settings [list | get | set | reset | create | remove] --help")
    console.log("       deskfleet-daemon shutdown [--auto-continue] [--continue-prompt <text>] [--wait] [--timeout <ms>] [--if-running] [--directory <path>]")
    return
  }
  if (values.info) {
    const { nativeInfo } = await import("@deskfleet/native")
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

  const { startDaemon } = await import("./daemon.ts")
  const { daemonControlDirectory } = await import("./control/discovery.ts")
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
