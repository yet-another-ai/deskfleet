import { deepStrictEqual } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { quintFiles, runNames } from "./check-specs.ts"
import { rustReplayModels, standaloneModels } from "./spec-bindings.ts"

using traces = mkdtempDisposableSync(resolve(tmpdir(), "deskfleet-replay-"))
const options = { stdio: "inherit", windowsHide: true } as const
const env = { ...process.env, DESKFLEET_QUINT_TRACES: traces.path }

const generated = new Set<string>()

function generate(model: string, suite: string): string[] {
  generated.add(model)
  const file = `specs/${model}.qnt`
  const names = runNames(readFileSync(file, "utf8"))
  if (!names.length) throw new Error(`${file} contains no run`)
  const dir = join(traces.path, model)
  mkdirSync(dir)
  const common = [file, "--backend", "typescript", "--seed", "1"]
  execFileSync("quint", [
    "test", ...common, "--match", `^(?:${names.join("|")})$`,
    "--out-itf", join(dir, "{test}.itf.json"),
  ], options)

  const samples = 200
  execFileSync("quint", [
    "run", ...common, "--max-steps", "20", "--max-samples", String(samples), "--n-traces", String(samples),
    "--verbosity", "1", "--out-itf", join(dir, "sample_{seq}.itf.json"),
  ], options)

  // Quint can report an ITF conversion error without failing the process.
  const expected = [...names, ...Array.from({ length: samples }, (_, i) => `sample_${i}`)]
    .map(name => `${name}.itf.json`)
  deepStrictEqual(readdirSync(dir).sort(), expected.toSorted())
  return expected.map(name => `Quint ${suite} ${name}`)
}

// PostgreSQL fixtures and native loopback peers run in the backend job.
if (process.argv.includes("--rust")) {
  if (!process.env.TEST_DATABASE_URL) throw new Error("Set TEST_DATABASE_URL for Rust replay")
  const expected = rustReplayModels.flatMap(model => generate(model, model))
  const result = spawnSync("cargo", [
    "test", "--locked", "--no-default-features", "--lib", "-p", "deskfleet-server", "-p", "deskfleet-native",
    "quint_itf", "--", "--nocapture", "--test-threads=1",
  ], { env, windowsHide: true, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stdout)
  const names = Array.from(result.stdout.matchAll(/^Quint .+\.itf\.json$/gm), match => match[0])
  deepStrictEqual(names.sort(), expected.sort())
  console.log(`Replayed ${names.length} Rust traces`)
} else {
  replayTypeScript()
}

function replayTypeScript() {
  const renderer = [
    ...generate("client_session_history", "Session history"),
    ...generate("client_session_reader", "Session reader"),
    ...generate("client_session_dependencies", "Session dependencies"),
    ...generate("client_session_submission", "Session submission"),
    ...generate("client_session_creation", "Session creation"),
    ...generate("client_inline_comments", "inline comments"),
    ...generate("client_session_inventory", "Session inventory"),
    ...generate("client_session_progress", "Session progress"),
    ...generate("client_workspace_catalog", "workspace catalog"),
    ...generate("client_remote_pin", "remote pin"),
    ...generate("ui_git", "Source Control"),
  ]
  const client = [
    ...generate("client_sync_convergence", "sync convergence"),
    ...generate("mux_streams", "Mux streams"),
    ...generate("recovery_admission", "recovery admission"),
  ]
  const daemon = [
    ...generate("daemon_central_sync", "central sync"),
    ...generate("daemon_sync_epochs", "sync epochs"),
    ...generate("daemon_history_round", "history round"),
    ...generate("daemon_durable_sync", "durable sync"),
    ...generate("daemon_terminal_attachment", "terminal attachment"),
    ...generate("daemon_credential_grace", "credential grace"),
    ...generate("daemon_mcp_conflict_guard", "MCP conflict guard"),
    ...generate("daemon_mcp_lock_lifetime", "MCP lock lifetime"),
    ...generate("daemon_registration_startup", "registration startup"),
  ]
  // Every new model must be driven by an implementation test. The same
  // model may drive both Rust and TypeScript, as mux_streams does.
  const bound = new Set([...generated, ...rustReplayModels])
  const unbound = quintFiles(readdirSync("specs")).map(name => name.slice(0, -4)).filter(name => !bound.has(name))
  deepStrictEqual(unbound, standaloneModels, "Update the replay binding when adding or retiring a model")

  const report = join(traces.path, "vitest.json")
  execFileSync(process.execPath, [
    "node_modules/vitest/vitest.mjs", "run", "--pool=threads", "--maxWorkers=1",
    "--project", "renderer", "--project", "main", "registration-sync.quint.test.ts",
    "mux-client.test.ts", "http-central-recovery.test.ts",
    "stores/agent-sessions.test.ts", "stores/fleet.test.ts", "stores/pinned-sessions.test.ts",
    "session-submission.quint.test.ts", "inline-comments.quint.test.ts", "SourceControlPanel.test.ts", "-t", "Quint ",
    "--silent", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`,
  ], { ...options, cwd: "apps/desktop", env })

  // Both runners can succeed with missing cases. Check every name, including
  // samples with identical filenames in different models.
  type Result = { assertionResults: { status: string; title: string }[] }
  const { testResults }: { testResults: Result[] } = JSON.parse(readFileSync(report, "utf8"))
  const passed = testResults.flatMap(test => test.assertionResults).filter(test => test.status === "passed")
  deepStrictEqual(passed.map(test => test.title).sort(), [...renderer, ...client].sort())

  const result = spawnSync(process.execPath, [
    "--test", "--test-isolation=none", "--test-reporter=tap", "--test-name-pattern=^Quint ",
    "apps/daemon/src/central/sync.quint.test.ts", "apps/daemon/src/central/live-sync.test.ts",
    "apps/daemon/src/terminals/attachment.quint.test.ts", "apps/daemon/src/terminals/credential-grace.quint.test.ts",
    "apps/daemon/src/mcp/conflict-guard.quint.test.ts", "apps/daemon/src/machine/registration-startup.quint.test.ts",
  ], { env, windowsHide: true, encoding: "utf8" })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stdout + result.stderr)
  const names = Array.from(result.stdout.matchAll(/^ok \d+ - (Quint .+\.itf\.json)$/gm), match => match[1])
  deepStrictEqual(names.sort(), daemon.sort())
  console.log(`Replayed ${renderer.length} renderer, ${client.length} client and ${daemon.length} daemon traces`)
}
