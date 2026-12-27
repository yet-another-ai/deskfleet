import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { realpathSync, symlinkSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { sourceDshRuntime } from "./index.ts"
import { apply, eligibleWorkspaceAclRoot, iterateWorkspaceSamples, prepareWorkspace, resolveContainedSample } from "./windows-acl.ts"

const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
const windows = { skip: process.platform !== "win32", timeout: 60_000 }
const { entryPoint } = sourceDshRuntime()
const runtime = createRequire(entryPoint)
const acl = (...args: string[]) => execFileSync("icacls.exe", args, { encoding: "utf8", windowsHide: true })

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
  // Hosted Windows workers can own these files as Administrators and retain
  // an explicit Full Control rule even after inherited rules are removed.
  const sid = execFileSync(pwsh, ["-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $parent = Get-Item -LiteralPath $env:DSH_ACL_FIXTURE
    icacls.exe $parent.FullName /setowner "*$($sid.Value)" /T | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot set fixture owner' }
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      $sid, '${mode === "full" ? "FullControl" : "Modify"}', 'ObjectInherit,ContainerInherit', 'None', 'Allow'))
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      $system, 'FullControl', 'ObjectInherit,ContainerInherit', 'None', 'Allow'))
    [IO.FileSystemAclExtensions]::SetAccessControl($parent, $acl)
    $child = Get-Acl -LiteralPath (Join-Path $parent.FullName 'workspace')
    if ($child.Access.Count -ne 2) { throw "Unexpected fixture permissions $($child.Sddl)" }
    $sid.Value
  `], { env: { ...process.env, DSH_ACL_FIXTURE: parent }, encoding: "utf8", windowsHide: true }).trim()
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

test("eligibleWorkspaceAclRoot accepts canonical fixed-drive roots and rejects drive roots", () => {
  // Junction/symlink/short-name inputs are normalized by the caller before this check.
  // Eligibility must not require the original workspace string to equal the real path.
  assert.equal(eligibleWorkspaceAclRoot("E:\\projects\\repo"), "E:\\projects\\repo")
  assert.equal(eligibleWorkspaceAclRoot("C:\\work\\deskfleet"), "C:\\work\\deskfleet")
  assert.equal(eligibleWorkspaceAclRoot("D:\\"), undefined)
  assert.equal(eligibleWorkspaceAclRoot("C:\\"), undefined)
  assert.equal(eligibleWorkspaceAclRoot("\\\\server\\share\\repo"), undefined)
  assert.equal(eligibleWorkspaceAclRoot("/home/user/repo"), undefined)
})

test("iterateWorkspaceSamples prefers nested git objects and walks past depth 1", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "df-dsh-sample-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (let index = 0; index < 80; index++) {
    await mkdir(join(root, `sibling-${String(index).padStart(3, "0")}`))
  }
  await mkdir(join(root, ".git", "objects"), { recursive: true })
  await mkdir(join(root, "nested", "deep"), { recursive: true })
  await writeFile(join(root, "nested", "deep", "file.txt"), "nested")
  const samples = [...iterateWorkspaceSamples(root, 96)]
  assert.ok(samples.some(path => path === join(root, ".git", "objects")), "preferred .git/objects missing")
  assert.ok(samples.some(path => path === join(root, "nested", "deep") || path === join(root, "nested", "deep", "file.txt")),
    "BFS must reach nested depth beyond the first directory level")
  assert.ok(samples.length <= 96 + 3, "preferred paths plus budget must stay bounded")
})

test("preferred samples refuse redirected .git Junctions and symlinks", async t => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "df-dsh-redirect-")))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const root = join(fixture, "workspace")
  const external = join(fixture, "external-git")
  const link = join(root, ".git")
  await mkdir(root)
  await mkdir(join(external, "objects"), { recursive: true })
  // Node Junctions need no elevation; directory symlinks may require Developer Mode on Windows.
  symlinkSync(external, link, process.platform === "win32" ? "junction" : "dir")
  assert.equal(resolveContainedSample(root, ".git"), undefined)
  assert.equal(resolveContainedSample(root, join(".git", "objects")), undefined)
  const samples = [...iterateWorkspaceSamples(root, 96)]
  assert.ok(!samples.some(path => path.includes("external-git")), "must not sample through redirected .git")
  assert.ok(!samples.includes(link))
  assert.ok(!samples.includes(join(root, ".git", "objects")))
})

test("DSH prepares ACL on the real path of a Junction workspace", windows, async t => {
  const { root, probe } = await workspace(t, "modify")
  const parent = await realpath(await mkdtemp(join(tmpdir(), "df-dsh-junc-")))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const link = join(parent, "via-junction")
  symlinkSync(root, link, "junction")
  assert.notEqual(link.toLowerCase(), root.toLowerCase())
  assert.equal(realpathSync.native(link).toLowerCase(), root.toLowerCase())
  let requests = 0
  await prepareWorkspace(entryPoint, link, async () => { requests++; return true }, t.signal)
  assert.equal(requests, 1)
  assert.deepEqual(probe(), [true, true, true, false])
})

test("DSH detects a Medium label beyond the old 64-entry depth-1 sample", windows, async t => {
  const { root } = await workspace(t, "full")
  // Mirror the surviving Medium-before-grant fixture on a late sibling. A depth-1
  // sample capped at 64 misses sibling-069 when readdir follows creation order;
  // the expanded BFS budget must still require repair.
  for (let index = 0; index < 70; index++) {
    await mkdir(join(root, `sibling-${String(index).padStart(3, "0")}`))
  }
  const late = join(root, "sibling-069")
  // Hosted runners may create these as Administrators; inspect only samples owned children.
  execFileSync(pwsh, ["-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    icacls.exe $env:DSH_LATE /setowner "*$($sid.Value)" | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot set late sibling owner' }
  `], { env: { ...process.env, DSH_LATE: late }, encoding: "utf8", windowsHide: true })
  acl(late, "/setintegritylevel", "(OI)(CI)M")
  const run = await shell(t, root, async () => "rejected", async () => assert.fail("unverified late sibling ran"))
  await assert.rejects(run(), /declined/)
})
