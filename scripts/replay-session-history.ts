import { deepStrictEqual, strictEqual } from "node:assert"
import { execFileSync } from "node:child_process"
import { mkdtempDisposableSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runNames } from "./check-specs.ts"

const model = "specs/client_session_history.qnt"
const names = runNames(readFileSync(model, "utf8"))
if (!names.length) throw new Error(`${model} contains no run`)

using traces = mkdtempDisposableSync(resolve(tmpdir(), "deskfleet-session-history-"))
const options = { stdio: "inherit", windowsHide: true } as const
const common = [model, "--backend", "typescript", "--seed", "1"]
execFileSync("quint", [
  "test", ...common, "--match", `^(?:${names.join("|")})$`,
  "--out-itf", join(traces.path, "{test}.itf.json"),
], options)

const samples = 20
execFileSync("quint", [
  "run", ...common, "--max-steps", "6", "--max-samples", String(samples), "--n-traces", String(samples),
  "--verbosity", "1", "--out-itf", join(traces.path, "sample_{seq}.itf.json"),
], options)

// Quint can report an ITF conversion error without failing the process.
const expected = [...names, ...Array.from({ length: samples }, (_, i) => `sample_${i}`)]
deepStrictEqual(readdirSync(traces.path).sort(), expected.map(name => `${name}.itf.json`).sort())

const report = join(traces.path, "vitest.json")
execFileSync(process.execPath, [
  "node_modules/vitest/vitest.mjs", "run", "--pool=threads", "--maxWorkers=1",
  "--project", "renderer", "stores/agent-sessions.test.ts", "-t", "Quint Session history",
  "--reporter=default", "--reporter=json", `--outputFile.json=${report}`,
], {
  ...options,
  cwd: "apps/desktop",
  env: { ...process.env, DESKFLEET_HISTORY_TRACES: traces.path },
})

// A name filter matching zero tests still exits successfully.
const { numPassedTests } = JSON.parse(readFileSync(report, "utf8"))
strictEqual(numPassedTests, expected.length, "Expected one passing Session history test per Quint trace")
