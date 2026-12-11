import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { normalizeTerminalCommand } from "./terminal-command.ts"

test("runs an unsplit command line through the platform shell", async context => {
  const cwd = await mkdtemp(join(tmpdir(), "df-terminal-command-"))
  context.after(() => rm(cwd, { recursive: true, force: true }))

  assert.deepEqual(normalizeTerminalCommand("/bin/bash -lc 'echo hello && echo $HOME'", undefined, cwd, "linux"), {
    command: "/bin/sh",
    args: ["-c", "/bin/bash -lc 'echo hello && echo $HOME'"],
  })
  assert.deepEqual(normalizeTerminalCommand("git status && git branch --show-current", [], cwd, "darwin"), {
    command: "/bin/sh",
    args: ["-c", "git status && git branch --show-current"],
  })
  assert.deepEqual(normalizeTerminalCommand('pwsh -NoProfile -Command "git status; git log -3 --oneline"', undefined, cwd, "win32"), {
    command: "cmd.exe",
    args: ["/d", "/s", "/c", 'pwsh -NoProfile -Command "git status; git log -3 --oneline"'],
  })
})

test("leaves a split argv, a single program, and a real program path untouched", async context => {
  const cwd = await mkdtemp(join(tmpdir(), "df-terminal-command-"))
  context.after(() => rm(cwd, { recursive: true, force: true }))

  assert.deepEqual(normalizeTerminalCommand("bash -lc 'echo hello'", ["-c", "echo"], cwd, "linux"), {
    command: "bash -lc 'echo hello'",
    args: ["-c", "echo"],
  })
  assert.deepEqual(normalizeTerminalCommand("/bin/bash", undefined, cwd, "linux"), { command: "/bin/bash", args: undefined })
  assert.deepEqual(normalizeTerminalCommand("where.exe", undefined, cwd, "win32"), { command: "where.exe", args: undefined })

  // A real program path that contains spaces must stay one program.
  const spaced = "program with space"
  await writeFile(join(cwd, spaced), "", "utf8")
  assert.deepEqual(normalizeTerminalCommand(spaced, undefined, cwd, "linux"), { command: spaced, args: undefined })
})
