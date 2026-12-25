import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { sourceDshRuntime } from "./index.ts"
import { apply, prepareWorkspace } from "./windows-acl.ts"

const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
const windows = { skip: process.platform !== "win32", timeout: 60_000 }
const { entryPoint } = sourceDshRuntime()
const runtime = createRequire(entryPoint)
const acl = (...args: string[]) => execFileSync("icacls.exe", args, { encoding: "utf8", windowsHide: true })

// Hosted Windows workers can open WRITE_OWNER through token privileges even
// with only Modify in the DACL. Disable ownership privileges on this test
// thread's copy of the token, retaining normal directory traversal rights.
function useFixturePermissions(t: TestContext, backend: string) {
  const koffi = createRequire(backend)("koffi")
  const security = koffi.load("advapi32.dll")
  const impersonateSelf = security.func("int ImpersonateSelf(int)")
  const revert = security.func("int RevertToSelf()")
  const open = security.func("int OpenThreadToken(void *, uint32, int, void *)")
  const lookup = security.func("int LookupPrivilegeValueW(str16, str16, void *)")
  const adjust = security.func("int AdjustTokenPrivileges(void *, int, void *, uint32, void *, void *)")
  const close = koffi.load("kernel32.dll").func("int CloseHandle(void *)")
  assert.ok(impersonateSelf(2)) // SecurityImpersonation
  t.after(() => { assert.ok(revert()) })
  const slot = Buffer.alloc(8)
  assert.ok(open(BigInt.asUintN(64, -2n), 0x20, 1, slot)) // GetCurrentThread(), TOKEN_ADJUST_PRIVILEGES
  const token = slot.readBigUInt64LE()
  try {
    const privileges = Buffer.alloc(16) // TOKEN_PRIVILEGES with one LUID and attributes = 0
    privileges.writeUInt32LE(1)
    for (const name of ["SeTakeOwnershipPrivilege", "SeRestorePrivilege"]) {
      assert.ok(lookup(null, name, privileges.subarray(4)))
      assert.ok(adjust(token, 0, privileges, 0, null, null))
    }
  } finally { close(token) }
}

function userRules(root: string) {
  return execFileSync(pwsh, ["-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($path in '.', 'existing', 'existing/old.txt') {
      $acl = Get-Acl -LiteralPath $path
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { throw "Unexpected owner on $path" }
      $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
        Where-Object { $_.IdentityReference -eq $sid } |
        ForEach-Object { "$path $($_.AccessControlType) $($_.FileSystemRights) $($_.IsInherited) $($_.InheritanceFlags) $($_.PropagationFlags)" }
    }
  `], { cwd: root, encoding: "utf8", windowsHide: true })
}

async function workspace(t: TestContext, mode: "modify" | "partial" | "full") {
  const runner = runtime.resolve("@deepseek-ai/dsh-sandbox-windows-acl/runner")
  const backend = runtime.resolve("@deepseek-ai/dsh-sandbox-windows-acl")
  const { AclWriteGrant, workspaceWriteSid } = await import(pathToFileURL(backend).href)
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "df-dsh-acl-")))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const temp = join(fixture, "temp")
  const parent = join(fixture, "data")
  const root = join(parent, "workspace")
  const existing = join(mode === "partial" ? parent : root, "existing")
  await mkdir(temp)
  await mkdir(root, { recursive: true })
  await mkdir(existing)
  await writeFile(join(existing, "old.txt"), "original")
  const sid = execFileSync(pwsh, ["-NonInteractive", "-Command", "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value"],
    { encoding: "utf8", windowsHide: true }).trim()
  // Elevated workers can create files owned by Administrators instead of the user.
  acl(parent, "/setowner", `*${sid}`, "/T")
  acl(parent, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)(${mode === "full" ? "F" : "M"})`, "*S-1-5-18:(OI)(CI)(F)")
  acl(root, "/reset", "/T")
  if (mode === "modify") useFixturePermissions(t, backend)
  if (mode === "partial") {
    // A privileged runner may propagate even a root-only grant. Move an unlabeled
    // sibling into the already granted root so the real DSH cache skips it.
    acl(root, "/grant", `*${sid}:(F)`)
    const grant = AclWriteGrant.create(workspaceWriteSid(root))
    try { grant.add(root, true) } finally { grant.dispose() }
    await rename(existing, join(root, "existing"))
  }

  const probe = () => JSON.parse(execFileSync(process.execPath, [
    runner, "--workspace", root, "--temp", temp, "--mode", "workspace-write", "--", process.execPath, "-e", `
      console.log(JSON.stringify(["top.txt", "existing/new.txt", "existing/old.txt", "../outside.txt"].map(path => {
        try { require("node:fs").writeFileSync(path, "updated"); return true }
        catch (error) { if (!["EPERM", "EACCES"].includes(error.code)) throw error; return false }
      })))
    `,
  ], { cwd: root, encoding: "utf8", windowsHide: true }))
  return { root, probe, AclWriteGrant }
}

for (const partial of [false, true]) {
  test(`DSH repairs ${partial ? "a root-only sandbox grant" : "an inherited Modify workspace"} once with approval`, windows, async t => {
    const { root, probe } = await workspace(t, partial ? "partial" : "modify")
    if (partial) assert.deepEqual(probe(), [true, false, false, false])
    const before = acl(root, "/T")
    const rootBefore = acl(root)
    const originalRules = userRules(root)
    assert.match(originalRules, /Modify/u)
    let requests = 0
    const prepare = (allow: boolean) => prepareWorkspace(entryPoint, root, async () => { requests++; return allow }, t.signal)
    await assert.rejects(prepare(false), /declined/, before)
    assert.equal(requests, 1)
    assert.equal(acl(root, "/T"), before)

    if (!partial) {
      const abort = new AbortController()
      await assert.rejects(prepareWorkspace(entryPoint, root, async () => {
        abort.abort()
        return true
      }, abort.signal), { name: "AbortError" })
      assert.equal(acl(root, "/T"), before)
    }

    await prepare(true)
    assert.equal(requests, 2)
    assert.equal(userRules(root), originalRules)
    if (partial) assert.equal(acl(root), rootBefore)
    assert.deepEqual(probe(), [true, true, true, false])
    assert.equal(await readFile(join(root, "existing", "old.txt"), "utf8"), "updated")
    await prepare(false)
    assert.equal(requests, 2)
  })
}

async function shell(t: TestContext, root: string, request: () => Promise<string>, next: () => Promise<unknown>) {
  const { LocalSandboxProvider } = await import(pathToFileURL(runtime.resolve("@deepseek-ai/dsh-sandbox-local")).href)
  const agent = { session: {} }
  let run!: () => Promise<unknown>
  await apply({
    sandbox: Object.create(LocalSandboxProvider.prototype),
    sandboxPolicy: { resolve: () => ({ mode: "workspace-write", workspaceRoot: root }) },
    approval: { request },
    on(_, execute) {
      run = () => execute({ name: "pwsh", agent, signal: t.signal, callId: "test",
        arguments: { command: "Get-Location", description: "Current directory" } }, next)
    },
  }, { entryPoint })
  return run
}

test("DSH remembers explicit refusal but retries cancelled or unavailable approval", windows, async t => {
  const { root } = await workspace(t, "modify")
  const before = acl(root, "/T")
  const outcomes = ["cancelled", "unavailable", "rejected"]
  const request = t.mock.fn(async () => outcomes.shift()!)
  const run = await shell(t, root, request, async () => assert.fail("unapproved command ran"))
  await assert.rejects(run(), /cancelled/)
  await assert.rejects(run(), /unavailable/)
  await assert.rejects(run(), /declined/)
  await assert.rejects(run(), /declined/)
  assert.equal(request.mock.callCount(), 3)
  assert.equal(acl(root, "/T"), before)
})

test("DSH retries a failed approved repair once for parallel calls in the same session", windows, async t => {
  const { root, probe, AclWriteGrant } = await workspace(t, "modify")
  const before = acl(root, "/T")
  const request = t.mock.fn(async () => "allowed-once")
  const run = await shell(t, root, request, async () => probe())
  // Fail inside the temporary grant and check the real descriptor after cleanup.
  const fault = t.mock.method(AclWriteGrant.prototype, "add", (_root: string, _standing: boolean, repair: (fn: () => void) => void) => {
    repair(() => { throw new Error("grant failed") })
  })
  try {
    await assert.rejects(run(), /grant failed/)
  } finally { fault.mock.restore() }
  assert.equal(acl(root, "/T"), before)
  const expected = [true, true, true, false]
  assert.deepEqual(await Promise.all([run(), run()]), [expected, expected])
  assert.equal(request.mock.callCount(), 2)
})

test("DSH verifies the first Full Control grant before dispatch without a repair prompt", windows, async t => {
  const { root, probe } = await workspace(t, "full")
  const run = await shell(t, root, async () => assert.fail("unexpected approval"), async () => {
    assert.match(acl(join(root, "existing")), /S-1-4-/u)
    return probe()
  })
  assert.deepEqual(await run(), [true, true, true, false])
})

test("DSH detects a child that kept its Medium label during the first grant", windows, async t => {
  const { root } = await workspace(t, "full")
  acl(join(root, "existing"), "/setintegritylevel", "(OI)(CI)M")
  const run = await shell(t, root, async () => "rejected", async () => assert.fail("unverified command ran"))
  await assert.rejects(run(), /declined/)
})
