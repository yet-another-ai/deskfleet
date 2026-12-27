import { deepStrictEqual } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runNames } from "./check-specs.ts"

using traces = mkdtempDisposableSync(resolve(tmpdir(), "deskfleet-replay-"))
const options = { stdio: "inherit", windowsHide: true } as const
const env = { ...process.env, DESKFLEET_QUINT_TRACES: traces.path }

function generate(model: string, suite: string): string[] {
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

const renderer = [
  ...generate("client_session_history", "Session history"),
  ...generate("client_session_reader", "Session reader"),
  ...generate("client_session_dependencies", "Session dependencies"),
  ...generate("client_session_submission", "Session submission"),
  ...generate("client_session_creation", "Session creation"),
  ...generate("client_session_inventory", "Session inventory"),
  ...generate("client_session_progress", "Session progress"),
  ...generate("client_workspace_catalog", "workspace catalog"),
  ...generate("client_remote_pin", "remote pin"),
]
const client = [
  ...generate("client_sync_convergence", "sync convergence"),
  ...generate("recovery_admission", "recovery admission"),
]
const daemon = [
  ...generate("daemon_central_sync", "central sync"),
  ...generate("daemon_sync_epochs", "sync epochs"),
  ...generate("daemon_history_round", "history round"),
  ...generate("daemon_durable_sync", "durable sync"),
]
const report = join(traces.path, "vitest.json")
execFileSync(process.execPath, [
  "node_modules/vitest/vitest.mjs", "run", "--pool=threads", "--maxWorkers=1",
  "--project", "renderer", "--project", "main", "registration-sync.quint.test.ts", "http-central-recovery.test.ts",
  "stores/agent-sessions.test.ts", "stores/fleet.test.ts", "stores/pinned-sessions.test.ts",
  "session-submission.quint.test.ts", "-t", "Quint ",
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
], { env, windowsHide: true, encoding: "utf8" })
if (result.error) throw result.error
if (result.status !== 0) throw new Error(result.stdout + result.stderr)
const names = Array.from(result.stdout.matchAll(/^ok \d+ - (Quint .+\.itf\.json)$/gm), match => match[1])
deepStrictEqual(names.sort(), daemon.sort())
console.log(`Replayed ${renderer.length} renderer, ${client.length} client and ${daemon.length} daemon traces`)
