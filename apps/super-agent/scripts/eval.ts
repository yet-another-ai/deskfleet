import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"

// Run the same model and capabilities with an isolated local channel. Only
// this disposable build grants the eval client permission to replace tools.
const app = resolve(import.meta.dirname, "..")
const args = process.argv.slice(2)
if (args.some(arg => arg.startsWith("--url"))) throw new Error("Only local eval targets are supported")
if (!args.includes("--list") && !process.env.AI_GATEWAY_API_KEY && !process.env.DESKFLEET_SUPER_AGENT_BASE_URL) {
  throw new Error("Configure AI_GATEWAY_API_KEY or DESKFLEET_SUPER_AGENT_BASE_URL and DESKFLEET_SUPER_AGENT_MODEL")
}
const output = join(app, ".eve")
mkdirSync(output, { recursive: true })
const cwd = mkdtempSync(join(output, "eval-"))
try {
  for (const file of ["agent", "evals", "package.json", "tsconfig.json"]) {
    cpSync(join(app, file), join(cwd, file), { recursive: true })
  }
  symlinkSync(join(app, "node_modules"), join(cwd, "node_modules"), "junction")
  cpSync(join(app, "scripts/channel.ts"), join(cwd, "agent/channels/eve.ts"))
  cpSync(resolve(app, "../../nix/super-agent-model-catalog.json"), join(cwd, ".eve/cache/model-catalog.json"))
  const env = { ...process.env }
  for (const key of ["DESKFLEET_SUPER_AGENT_SECRET", "DESKFLEET_SUPER_AGENT_API_URL", "WORKFLOW_POSTGRES_URL",
    "EVE_EVAL_AUTH_TOKEN", "EVE_EVAL_OIDC_TOKEN"]) delete env[key]
  const result = spawnSync(process.execPath, [join(app, "node_modules/eve/bin/eve.js"), "eval", ...args], {
    cwd, env, stdio: "inherit",
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(cwd, { force: true, recursive: true })
}
