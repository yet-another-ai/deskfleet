import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { runProbeCommand } from "../src/providers/setup-process.ts"
import { resolveProviderInstaller } from "../src/providers/setup.ts"

// Run independently of the daemon worker pool: this is a real PowerShell
// process smoke test, not a test of shell startup under concurrent workloads.

test("background Codex installer exits without answering its final launch prompt", {
  skip: process.platform !== "win32", timeout: 20_000,
}, async t => {
  const shell = "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
  const launch = await resolveProviderInstaller({ template: "codex", name: "codex", inheritShellEnvironment: false, env: {} }, {
    platform: "win32", env: { ...process.env, PATH: "C:\\Program Files\\PowerShell\\7" },
    executable: async path => path === shell,
  }, { nonInteractive: true })
  assert.equal(launch.env.CODEX_NON_INTERACTIVE, "1")
  assert.equal(launch.args.includes("-NonInteractive"), true)
  // Keep the real installer command construction. Run the mock through -File so
  // Windows CreateProcess quoting cannot mangle the nested PowerShell script, and
  // throw instead of Read-Host so a missing opt-out fails under closed stdin
  // instead of hanging until SIGKILL.
  const directory = await mkdtemp(join(tmpdir(), "df-codex-installer-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const scriptPath = join(directory, "install-mock.ps1")
  // runProbeCommand rejects without stdout on SIGKILL. Leave timestamps behind
  // so a slow PowerShell startup is distinguishable from an installer prompt.
  const trace = join(directory, "stages.txt")
  await writeFile(scriptPath, [
    "function Mark-Stage($stage) {",
    "  $ms = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [long]$env:STARTED_MS",
    "  [IO.File]::AppendAllText($env:STAGE_FILE, \"$stage=${ms}ms \")",
    "}",
    "Mark-Stage 'shell'",
    "function Invoke-RestMethod {",
    "  @'",
    "Mark-Stage 'installer'",
    "if ($env:CODEX_NON_INTERACTIVE -ne '1') { throw 'Start Codex now?' }",
    "Write-Output 'Installed'",
    "'@",
    "}",
    launch.args.at(-1)!,
    "Mark-Stage 'installed'",
    "",
  ].join("\n"))
  const commandIndex = launch.args.lastIndexOf("-Command")
  assert.ok(commandIndex >= 0)
  const started = Date.now()
  const value = await runProbeCommand(
    launch.command,
    [...launch.args.slice(0, commandIndex), "-File", scriptPath],
    { ...launch.env, STAGE_FILE: trace, STARTED_MS: String(started) },
    launch.cwd,
    t.signal,
    15_000,
  ).finally(async () => {
    const elapsed = Date.now() - started
    const stages = await readFile(trace, "utf8").catch(() => "no shell marker ")
    t.diagnostic(`PowerShell ${stages}exit=${elapsed}ms`)
  })
  assert.equal(value.code, 0, value.stderr)
  assert.match(value.stdout, /Installed/u)
  assert.doesNotMatch(value.stdout, /Start Codex now/u)
})
