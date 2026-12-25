import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { sourceDshRuntime } from "./index.ts"
import { prepareWorkspace } from "./windows-acl.ts"

const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe"

function userRules(root: string) {
  return execFileSync(pwsh, ["-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($path in '.', 'existing', 'existing/old.txt') {
      (Get-Acl -LiteralPath $path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
        Where-Object { $_.IdentityReference -eq $sid } |
        ForEach-Object { "$path $($_.AccessControlType) $($_.FileSystemRights) $($_.IsInherited) $($_.InheritanceFlags) $($_.PropagationFlags)" }
    }
  `], { cwd: root, encoding: "utf8", windowsHide: true })
}

for (const partial of [false, true]) {
  test(`DSH repairs ${partial ? "a root-only sandbox grant" : "an inherited Modify workspace"} once with approval`, {
    skip: process.platform !== "win32", timeout: 60_000,
  }, async t => {
    const { entryPoint } = sourceDshRuntime()
    const runner = createRequire(entryPoint).resolve("@deepseek-ai/dsh-sandbox-windows-acl/runner")
    const fixture = await mkdtemp(join(tmpdir(), "df-dsh-acl-"))
    t.after(() => rm(fixture, { recursive: true, force: true }))
    const temp = join(fixture, "temp")
    const parent = join(fixture, "data")
    const root = join(parent, "workspace")
    const old = join(root, "existing", "old.txt")
    await mkdir(temp)
    await mkdir(parent)
    const sid = execFileSync(pwsh, ["-NonInteractive", "-Command", "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value"],
      { encoding: "utf8", windowsHide: true }).trim()
    const acl = (...args: string[]) => execFileSync("icacls.exe", args, { encoding: "utf8", windowsHide: true })
    // Drop inherited Administrators grants even on an elevated Windows CI worker.
    acl(parent, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)(M)`, "*S-1-5-18:(OI)(CI)(F)")
    await mkdir(join(root, "existing"), { recursive: true })
    await writeFile(old, "original")

    const probe = () => JSON.parse(execFileSync(process.execPath, [
      runner, "--workspace", root, "--temp", temp, "--mode", "workspace-write", "--", process.execPath, "-e", `
        console.log(JSON.stringify(["top.txt", "existing/new.txt", "existing/old.txt", "../outside.txt"].map(path => {
          try { require("node:fs").writeFileSync(path, "updated"); return true }
          catch (error) { if (!["EPERM", "EACCES"].includes(error.code)) throw error; return false }
        })))
      `,
    ], { cwd: root, encoding: "utf8", windowsHide: true }))

    if (partial) {
      acl(root, "/grant", `*${sid}:(F)`)
      assert.deepEqual(probe(), [true, false, false, false])
    }
    const before = acl(root, "/T")
    const rootBefore = acl(root)
    const originalRules = userRules(root)
    assert.match(originalRules, /Modify/u)
    let requests = 0
    const prepare = (allow: boolean) => prepareWorkspace(entryPoint, root, async () => { requests++; return allow }, t.signal)
    await assert.rejects(prepare(false), /declined/)
    assert.equal(requests, 1)
    assert.equal(acl(root, "/T"), before)

    if (!partial) {
      const abort = new AbortController()
      await assert.rejects(prepareWorkspace(entryPoint, root, async () => {
        abort.abort()
        return true
      }, abort.signal), { name: "AbortError" })
      assert.equal(acl(root, "/T"), before)

      // Fail inside the temporary grant and check the real descriptor after cleanup.
      const backend = createRequire(entryPoint).resolve("@deepseek-ai/dsh-sandbox-windows-acl")
      const { AclWriteGrant } = await import(pathToFileURL(backend).href)
      const fault = t.mock.method(AclWriteGrant.prototype, "add", (_root: string, _standing: boolean, repair: (fn: () => void) => void) => {
        repair(() => { throw new Error("grant failed") })
      })
      try {
        await assert.rejects(prepareWorkspace(entryPoint, root, async () => true, t.signal), /grant failed/)
      } finally { fault.mock.restore() }
      assert.equal(acl(root, "/T"), before)
    }

    await prepare(true)
    assert.equal(requests, 2)
    assert.equal(userRules(root), originalRules)
    if (partial) assert.equal(acl(root), rootBefore)
    assert.deepEqual(probe(), [true, true, true, false])
    assert.equal(await readFile(old, "utf8"), "updated")
    await prepare(false)
    assert.equal(requests, 2)
  })
}
