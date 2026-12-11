import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { normalizeTerminalCommand } from "./terminal-command.ts"

test("normalizes a complete command line sent as the ACP command and args", async context => {
  const cwd = await mkdtemp(join(tmpdir(), "df-terminal-command-"))
  context.after(() => rm(cwd, { recursive: true, force: true }))

  assert.deepEqual(normalizeTerminalCommand("/bin/bash -lc 'echo hello && echo $HOME'", undefined, cwd), {
    command: "/bin/bash",
    args: ["-lc", "echo hello && echo $HOME"],
  })
  assert.deepEqual(normalizeTerminalCommand("bash -lc 'echo '\\''hi'\\'''", [], cwd), {
    command: "bash",
    args: ["-lc", "echo 'hi'"],
  })
  assert.deepEqual(normalizeTerminalCommand("/bin/bash", undefined, cwd), { command: "/bin/bash", args: undefined })
  assert.deepEqual(normalizeTerminalCommand("bash -lc 'echo hello'", ["-c", "echo"], cwd), {
    command: "bash -lc 'echo hello'",
    args: ["-c", "echo"],
  })

  // An unbalanced quote is not a command line this boundary can split.
  assert.deepEqual(normalizeTerminalCommand("bash -lc 'echo hello", undefined, cwd), {
    command: "bash -lc 'echo hello",
    args: undefined,
  })

  // A real program path that contains spaces must stay one program.
  const spaced = join(cwd, "program with space")
  await writeFile(spaced, "", "utf8")
  assert.deepEqual(normalizeTerminalCommand(spaced, undefined, cwd), { command: spaced, args: undefined })
})
