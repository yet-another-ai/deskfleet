import assert from "node:assert/strict"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { NativeTerminal, TerminalConfig } from "@deskfleet/native"
import { discoverAvailableShells } from "./shells.ts"
import { TerminalSessions } from "./terminals.ts"

class StubTerminal {
  #done = false
  async write() {}
  async resize() {}
  async nextEvent() {
    if (this.#done) return null
    this.#done = true
    return { kind: "exit", exitCode: 0 }
  }
  async close() {}
}

test("discoverAvailableShells parses /etc/shells on Unix and well-known paths on Windows", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-shells-discover-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const etcShells = join(directory, "etc-shells")
  const zshPath = join(directory, "zsh")
  const fishPath = join(directory, "fish")
  await writeFile(etcShells, `# comment\n${zshPath}\n\n${fishPath}\nrelative/ignored\n`)
  await writeFile(zshPath, "#!/bin/sh\n", { mode: 0o755 })
  await writeFile(fishPath, "#!/bin/sh\n", { mode: 0o755 })
  if (process.platform !== "win32") {
    await chmod(zshPath, 0o755)
    await chmod(fishPath, 0o755)
  }

  const unixShells = await discoverAvailableShells({
    platform: "darwin",
    env: { SHELL: zshPath },
    etcShellsPath: etcShells,
    checkExecutable: async path => path === zshPath || path === fishPath,
  })
  assert.deepEqual(unixShells.map(option => option.path), [zshPath, fishPath])

  const winShells = await discoverAvailableShells({
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    checkExecutable: async path => path === "C:\\Program Files\\PowerShell\\7\\pwsh.exe" || path === "C:\\Windows\\System32\\cmd.exe",
  })
  assert.deepEqual(winShells.map(option => option.path), [
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Windows\\System32\\cmd.exe",
  ])
  assert.match(winShells[0]!.label, /^PowerShell 7/u)
  assert.match(winShells[1]!.label, /^Command Prompt/u)
})

test("TerminalSessions applies configured defaultShell to interactive shells without affecting explicit commands", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-default-shell-"))
  const customShell = join(directory, "fish")
  await writeFile(customShell, "#!/bin/sh\n", { mode: 0o755 })
  if (process.platform !== "win32") await chmod(customShell, 0o755)

  let configured: string | null = customShell
  const configs: TerminalConfig[] = []
  const sessions = new TerminalSessions({
    directory: join(directory, "terminals"),
    defaultShell: async () => configured,
    factory: async config => {
      configs.push(config)
      return new StubTerminal() as unknown as NativeTerminal
    },
  })
  context.after(async () => {
    try { await sessions.close() }
    finally { await rm(directory, { recursive: true, force: true }) }
  })

  await sessions.dial({ mode: "create", terminalId: "shell-1", cwd: directory, cols: 80, rows: 24 })
  if (process.platform === "win32") {
    assert.equal(configs[0]!.command, customShell)
  } else {
    assert.equal(configs[0]!.command, undefined)
    assert.equal(configs[0]!.env?.SHELL, customShell)
    assert.equal(configs[0]!.env?.ZDOTDIR, undefined, "non-zsh configured shell must not receive zsh ZDOTDIR wrapper")
  }

  await sessions.run({ terminalId: "setup-1", title: "Setup", command: "/usr/bin/env", cwd: directory, cols: 80, rows: 24 })
  assert.equal(configs[1]!.command, "/usr/bin/env")
  assert.equal(configs[1]!.env?.SHELL, undefined)

  configured = join(directory, "deleted-shell")
  await assert.rejects(
    sessions.dial({ mode: "create", terminalId: "shell-2", cwd: directory, cols: 80, rows: 24 }),
    /does not exist/u,
  )
})
