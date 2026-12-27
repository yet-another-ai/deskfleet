import { lstatSync, opendirSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { pathToFileURL } from "node:url"

export const windowsAclPlugin = import.meta.url

/** Bound independently of checkout size. Prefer nested writable trees depth-1 sampling misses. */
const SAMPLE_BUDGET = 96
const PREFERRED_SAMPLES = [".git", join(".git", "objects"), "target"]

/**
 * Canonical fixed-drive workspace roots are eligible for ACL prep.
 * Callers must pass `realpathSync.native(workspace)` so Junction, symlink,
 * Dev Drive mount, and 8.3 short-name inputs prepare their real directory.
 */
export function eligibleWorkspaceAclRoot(root: string): string | undefined {
  const drive = win32.parse(root).root
  if (root === drive || !/^[a-z]:\\$/iu.test(drive)) return undefined
  return root
}

/**
 * Resolve a preferred relative path only through real directories/files.
 * Intermediate Junctions or symlinks are refused so sampling cannot leave the workspace tree.
 */
export function resolveContainedSample(root: string, relative: string): string | undefined {
  let current = root
  const parts = relative.split(/[/\\]/u).filter(Boolean)
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index]!)
    try {
      const info = lstatSync(current)
      if (index < parts.length - 1) {
        if (!info.isDirectory()) return undefined
      } else if (!info.isDirectory() && !info.isFile()) {
        return undefined
      }
    } catch { return undefined }
  }
  return current
}

/** Prefer key nested trees, then BFS files/directories until the sample budget is spent. */
export function* iterateWorkspaceSamples(root: string, budget = SAMPLE_BUDGET): Generator<string> {
  const seen = new Set<string>([root.toLowerCase()])
  const queue = [root]
  for (const relative of PREFERRED_SAMPLES) {
    const path = resolveContainedSample(root, relative)
    if (!path) continue
    const key = path.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    yield path
    try {
      if (lstatSync(path).isDirectory()) queue.push(path)
    } catch { /* disappeared between resolve and enqueue */ }
  }
  let probed = 0
  while (queue.length && probed < budget) {
    const directory = queue.shift()!
    let children
    try { children = opendirSync(directory) } catch { continue }
    try {
      // Dirent type checks do not follow links, so Junction/symlink children stay outside the sample.
      for (let entry; (entry = children.readSync()) && probed < budget;) {
        if (!entry.isDirectory() && !entry.isFile()) continue
        const path = join(directory, entry.name)
        const key = path.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        probed++
        yield path
        if (entry.isDirectory()) queue.push(path)
      }
    } finally { children.closeSync() }
  }
}

interface ShellCall {
  name: string
  callId: string
  signal: AbortSignal
  agent?: { session: object }
  arguments?: { command?: string; description?: string; sandbox_permissions?: string }
}

interface PluginContext {
  sandbox: { runnerCommand?: unknown }
  sandboxPolicy: { resolve(request: { session: object }): { mode: string; workspaceRoot: string } }
  approval: { request(request: { agent: object; callId: string; signal: AbortSignal; toolName: string; reason: string }): Promise<string> }
  on(name: "tools/execute", handler: (call: ShellCall, next: () => Promise<unknown>) => Promise<unknown>): void
}

/** The tool dispatch hook runs inside the open turn, before background job admission or shell startup. */
export async function apply(ctx: PluginContext, { entryPoint }: { entryPoint: string }) {
  const { LocalSandboxProvider } = await import(pathToFileURL(createRequire(entryPoint).resolve("@deepseek-ai/dsh-sandbox-local")).href)
  if (!(ctx.sandbox instanceof LocalSandboxProvider) || ctx.sandbox.runnerCommand) return
  const prepared = new WeakMap<object, Promise<void>>()
  ctx.on("tools/execute", async (call, next) => {
    const { agent, callId, signal } = call
    if (call.name !== "pwsh" || !agent || !call.arguments?.command || !call.arguments.description
      || call.arguments.sandbox_permissions === "danger-full-access") return next()
    const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
    if (policy.mode !== "workspace-write") return next()
    let pending = prepared.get(agent.session)
    if (!pending) {
      let rejected = false
      pending = prepareWorkspace(entryPoint, policy.workspaceRoot, async reason => {
        const decision = await ctx.approval.request({ agent, callId, signal, toolName: "deskfleet-windows-workspace-acl", reason })
        signal.throwIfAborted()
        if (decision === "allowed-once") return true
        if (decision === "cancelled") throw new Error("Workspace sandbox repair approval cancelled.")
        if (decision !== "rejected") throw new Error("Workspace sandbox repair approval unavailable.")
        rejected = true
        return false
      }, signal)
      // Share in-flight work. Only success and an explicit refusal last for the session.
      prepared.set(agent.session, pending)
      pending.catch(() => { if (!rejected || signal.aborted) prepared.delete(agent.session) })
    }
    await pending
    signal.throwIfAborted()
    return next()
  })
}

const READ_CONTROL = 0x20000
const WRITE_DAC = 0x40000
const WRITE_OWNER = 0x80000
const INHERITED_ACE = 0x10
const DACL = 4
const LOW_SID = Buffer.from("010100000000001000100000", "hex") // S-1-16-4096

/** Resolve the same native library as the pinned Windows runner, including under pnpm. */
function windowsSecurity(backend: string, workspaceSid: string) {
  const koffi = createRequire(backend)("koffi")
  const kernel = koffi.load("kernel32.dll")
  const security = koffi.load("advapi32.dll")
  const open = kernel.func("void *CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)")
  const close = kernel.func("int CloseHandle(void *)")
  const free = kernel.func("void *LocalFree(void *)")
  const lastError = kernel.func("uint32 GetLastError()")
  const driveType = kernel.func("uint32 GetDriveTypeW(str16)")
  const tokenInfo = security.func("int GetTokenInformation(void *, uint32, void *, uint32, void *)")
  const sidSize = security.func("uint32 GetLengthSid(void *)")
  const parseSid = security.func("int ConvertStringSidToSidW(str16, void *)")
  const getSecurity = security.func("uint32 GetSecurityInfo(void *, uint32, uint32, void *, void *, void *, void *, void *)")
  const setSecurity = security.func("uint32 SetSecurityInfo(void *, uint32, uint32, void *, void *, void *, void *)")
  const readPointer = (slot: Buffer): bigint => slot.readBigUInt64LE()
  const copy = (ptr: bigint, size: number) => Buffer.from(koffi.decode(ptr, "uint8_t", size))
  const sid = (ptr: bigint) => copy(ptr, sidSize(ptr))
  // GetCurrentProcessToken() is a pseudo handle. TOKEN_USER starts with a SID pointer.
  const user = Buffer.alloc(256)
  if (!tokenInfo(BigInt.asUintN(64, -4n), 1, user, user.length, Buffer.alloc(4))) throw new Error("Cannot read Windows user")
  const caller = sid(readPointer(user))
  const slot = Buffer.alloc(8)
  if (!parseSid(workspaceSid, slot)) throw new Error("Cannot read DSH workspace SID")
  const capability = sid(readPointer(slot))
  free(readPointer(slot))

  function withHandle<T>(path: string, rights: number, fn: (handle: bigint) => T): T | undefined {
    // OPEN_EXISTING, BACKUP_SEMANTICS, OPEN_REPARSE_POINT. Hold the root against rename during the edit.
    const handle = open(path, rights, 3, null, 3, 0x02200000, null)
    if (handle === null || handle === 0xffffffffffffffffn || handle === -1n) {
      const code = lastError()
      if (code === 5) return undefined
      throw new Error("Cannot inspect workspace permissions (Win32 " + code + ")")
    }
    try { return fn(handle) } finally { close(handle) }
  }

  // Copy the kernel's ACL before releasing the descriptor. Keep each ACE opaque
  // so removal preserves unrelated entries, their flags, and their stored order.
  function acl(slot: Buffer) {
    const ptr = readPointer(slot)
    const entries: Buffer[] = []
    if (!ptr) return { revision: 2, entries }
    const data = copy(ptr, koffi.decode(ptr, 2, "uint16_t"))
    let offset = 8
    for (let index = 0; index < data.readUInt16LE(4); index++) {
      const size = data.readUInt16LE(offset + 2)
      if (size < 4 || offset + size > data.length) throw new Error("Invalid Windows ACL")
      entries.push(data.subarray(offset, offset + size))
      offset += size
    }
    return { revision: data[0]!, entries }
  }

  function read(handle: bigint) {
    const owner = Buffer.alloc(8), dacl = Buffer.alloc(8), labels = Buffer.alloc(8), descriptor = Buffer.alloc(8)
    const code = getSecurity(handle, 1, 1 | DACL | 16, owner, null, dacl, labels, descriptor)
    if (code) throw new Error("Cannot read workspace security (Win32 " + code + ")")
    try {
      const mandatory = acl(labels).entries.find(entry => entry[0] === 0x11)
      return {
        owned: !!readPointer(owner) && sid(readPointer(owner)).equals(caller),
        low: mandatory?.subarray(8).equals(LOW_SID) ?? false,
        ...acl(dacl),
      }
    } finally { free(readPointer(descriptor)) }
  }

  function write(handle: bigint, revision: number, entries: Buffer[]) {
    const header = Buffer.alloc(8)
    header[0] = revision
    header.writeUInt16LE(entries.length, 4)
    const data = Buffer.concat([header, ...entries])
    data.writeUInt16LE(data.length, 2)
    const code = setSecurity(handle, 1, DACL, null, null, data, null)
    if (code) throw new Error("Cannot apply workspace permissions (Win32 " + code + ")")
  }

  function inspect(root: string) {
    const state = withHandle(root, READ_CONTROL | WRITE_DAC, read)
    if (!state?.owned || !state.entries.length) return "skip"
    const standing = state.low && state.entries.some(entry => entry[0] === 0 && entry.subarray(8).equals(capability))
    if (!standing && !withHandle(root, WRITE_OWNER, () => true)) return "repair"
    // DSH caches the root even if Windows could not propagate its Low label.
    // Prefer nested writable trees, then BFS within a fixed budget. A disappearing
    // or locked child is not evidence that the workspace needs new permissions.
    for (const path of iterateWorkspaceSamples(root)) {
      try {
        const info = withHandle(path, READ_CONTROL, read)
        if (info?.owned && !info.low && (standing || !withHandle(path, WRITE_OWNER, () => true))) return "repair"
      } catch { /* best-effort child sample */ }
    }
    return standing ? "ready" : "uninitialized"
  }

  function repair(root: string, apply: () => void) {
    const result = withHandle(root, READ_CONTROL | WRITE_DAC, handle => {
      const state = read(handle)
      if (!state.owned || !state.entries.length) throw new Error("Workspace ownership changed")
      // A separate allow entry grants only WRITE_OWNER to the current owner.
      // DSH's restricted capability never receives this right.
      const temporary = Buffer.alloc(8 + caller.length)
      temporary[1] = 3 // OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
      temporary.writeUInt16LE(temporary.length, 2)
      temporary.writeUInt32LE(WRITE_OWNER, 4)
      caller.copy(temporary, 8)
      if (state.entries.some(entry => entry.equals(temporary))) {
        apply()
        return true
      }
      const inherited = state.entries.findIndex(entry => entry[1]! & INHERITED_ACE)
      state.entries.splice(inherited < 0 ? state.entries.length : inherited, 0, temporary)
      try {
        write(handle, state.revision, state.entries)
        apply()
      } finally {
        const current = read(handle)
        const index = current.entries.findIndex(entry => entry.equals(temporary))
        if (index >= 0) {
          current.entries.splice(index, 1)
          write(handle, current.revision, current.entries)
          if (read(handle).entries.some(entry => entry.equals(temporary))) throw new Error("Temporary WRITE_OWNER permission remains")
        }
      }
      return true
    })
    if (!result) throw new Error("Cannot open the workspace for sandbox setup")
  }
  return { driveType, inspect, repair }
}

/** Only the bundled ACP process calls this, before dispatching the first confined shell. */
export async function prepareWorkspace(entryPoint: string, workspace: string, approve: (reason: string) => Promise<boolean>, signal: AbortSignal) {
  signal.throwIfAborted()
  // Resolve Junctions, symlinks, Dev Drive mounts, and short names first. Compare
  // against the drive root only — never require the input string to already be canonical.
  const root = eligibleWorkspaceAclRoot(realpathSync.native(workspace))
  if (!root) return
  const drive = win32.parse(root).root
  const backend = createRequire(entryPoint).resolve("@deepseek-ai/dsh-sandbox-windows-acl")
  const { isTempRootInsideWorkspace, AclWriteGrant, workspaceWriteSid } = await import(pathToFileURL(backend).href)
  if (isTempRootInsideWorkspace(root, tmpdir())) return
  const workspaceSid = workspaceWriteSid(root)
  const security = windowsSecurity(backend, workspaceSid)
  if (security.driveType(drive) !== 3) return
  signal.throwIfAborted()
  let state = security.inspect(root)
  if (state === "skip" || state === "ready") return
  if (state === "uninitialized") {
    // WRITE_OWNER permits DSH to set the root label, but does not prove that
    // children inherited it. Verify the normal standing grant before dispatch.
    const grant = AclWriteGrant.create(workspaceSid)
    try { grant.add(root, true) } finally { grant.dispose() }
    state = security.inspect(root)
    if (state === "ready") return
    if (state !== "repair") throw new Error("Cannot verify the DSH workspace grant")
  }
  const identity = lstatSync(root, { bigint: true })
  const message = "Repair the DeepSeek sandbox for " + root + "? Temporarily grant your account WRITE_OWNER on this tree to propagate the sandbox write rule and Low integrity label. The sandbox rules remain."
  if (!await approve(message)) throw new Error("Workspace sandbox repair declined. Do not retry or change ACLs. Use file tools or report the blocked shell.")
  signal.throwIfAborted()
  const grant = AclWriteGrant.create(workspaceSid)
  try {
    grant.add(root, true, (apply: () => void) => {
      const current = lstatSync(root, { bigint: true })
      if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino || realpathSync.native(root) !== root) {
        throw new Error("Workspace changed during approval")
      }
      if (security.inspect(root) === "ready") return
      security.repair(root, apply)
      if (security.inspect(root) !== "ready") throw new Error("Windows could not propagate the DSH sandbox grant. Stop and report the workspace permissions issue.")
    })
  } finally { grant.dispose() }
}
