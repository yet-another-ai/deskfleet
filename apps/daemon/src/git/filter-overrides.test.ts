import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { dirname, isAbsolute } from "node:path"
import { promisify } from "node:util"
import test from "node:test"
import { withGitFilterOverrides } from "./filter-overrides.ts"

const exec = promisify(execFile)
const configPath = (flags: string[]) => {
  assert.equal(flags[0], "-c")
  assert.ok(flags[1]?.startsWith("include.path="))
  const path = flags[1]!.slice("include.path=".length)
  assert.ok(isAbsolute(path))
  return path
}

test("Git filter overrides pass through without files when no drivers are configured", async () => {
  const value = await withGitFilterOverrides([], async flags => {
    assert.deepEqual(flags, [])
    return "complete"
  })
  assert.equal(value, "complete")
})

test("Git filter overrides preserve names and empty values through an included file", async () => {
  const names = ["copy=identity", "文本转换", 'path\\quoted"name']
  let path = ""
  const result = await withGitFilterOverrides(names, async flags => {
    path = configPath(flags)
    for (const name of names) {
      for (const field of ["clean", "smudge", "process", "required"]) {
        const { stdout } = await exec("git", [...flags, "config", "--get", `filter.${name}.${field}`], { encoding: "utf8", windowsHide: true })
        assert.equal(stdout.trimEnd(), field === "required" ? "false" : "")
      }
    }
    assert.ok((await fs.stat(path)).isFile())
    return 42
  })
  assert.equal(result, 42)
  await assert.rejects(fs.stat(dirname(path)), { code: "ENOENT" })
})

test("Git filter overrides remove temporary files when the callback fails", async () => {
  const failure = new Error("command failed")
  let path = ""
  await assert.rejects(withGitFilterOverrides(["example"], async flags => {
    path = configPath(flags)
    assert.ok((await fs.stat(path)).isFile())
    throw failure
  }), error => error === failure)
  await assert.rejects(fs.stat(dirname(path)), { code: "ENOENT" })
})

test("Git filter overrides remove the temporary directory when writing fails", async context => {
  const failure = new Error("write failed")
  let path = ""
  const write = context.mock.method(fs, "writeFile", async (target: Parameters<typeof fs.writeFile>[0]) => {
    path = String(target)
    throw failure
  })
  syncBuiltinESMExports()
  context.after(() => { write.mock.restore(); syncBuiltinESMExports() })
  let called = false
  await assert.rejects(withGitFilterOverrides(["example"], async () => { called = true }), error => error === failure)
  assert.equal(called, false)
  assert.ok(path)
  await assert.rejects(fs.stat(dirname(path)), { code: "ENOENT" })
})

test("Git filter override files stay isolated across concurrent commands", async () => {
  let finishFirst!: () => void
  let firstReady!: () => void
  const ready = new Promise<void>(resolve => { firstReady = resolve })
  const finish = new Promise<void>(resolve => { finishFirst = resolve })
  let firstPath = "", secondPath = ""
  const first = withGitFilterOverrides(["first"], async flags => {
    firstPath = configPath(flags)
    firstReady()
    await finish
    assert.ok((await fs.stat(firstPath)).isFile())
  })
  try {
    await Promise.race([ready, first])
    await withGitFilterOverrides(["second"], async flags => {
      secondPath = configPath(flags)
      assert.notEqual(dirname(firstPath), dirname(secondPath))
      assert.ok((await fs.stat(firstPath)).isFile())
      assert.ok((await fs.stat(secondPath)).isFile())
    })
    await assert.rejects(fs.stat(dirname(secondPath)), { code: "ENOENT" })
    assert.ok((await fs.stat(firstPath)).isFile())
  } finally {
    finishFirst()
    await first
  }
  await assert.rejects(fs.stat(dirname(firstPath)), { code: "ENOENT" })
})

test("Git filter overrides reject unrepresentable names before creating files", async context => {
  let created = false
  const create = context.mock.method(fs, "mkdtemp", async () => { created = true; throw new Error("unexpected creation") })
  syncBuiltinESMExports()
  context.after(() => { create.mock.restore(); syncBuiltinESMExports() })
  for (const name of ["new\nline", "nul\0byte"]) {
    await assert.rejects(withGitFilterOverrides([name], async () => assert.fail("unexpected callback")), /newlines or NUL bytes/u)
  }
  assert.equal(created, false)
})
