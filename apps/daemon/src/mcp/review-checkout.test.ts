import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { openInMemoryCatalog } from "@deskfleet/native"
import type { AgentActor, AgentInput } from "@deskfleet/protocol/agent"
import type { GitPreparedRevision } from "@deskfleet/protocol/git"
import { GitTimeoutError } from "../git/execution.ts"
import { DaemonCatalog } from "../machine/catalog.ts"
import { ManagedSessionWorktrees } from "../worktrees/session-worktrees.ts"
import { createMcpSession } from "./dispatch.ts"
import { deliverSessionExchange } from "./exchanges.ts"
import { makeTestOperations, makeTestSessionRecord, makeTestSnapshot } from "./test-fixtures.ts"

const execute = promisify(execFile)
async function git(directory: string, ...args: string[]) {
  return (await execute("git", ["-C", directory, ...args])).stdout.trimEnd()
}

test("independent review provisions the delivered commit and only attests its clean checkout", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-review-")))
  const repo = join(root, "repo")
  const host = join(root, "host")
  const catalog = new DaemonCatalog(host)
  t.after(async () => {
    await catalog.close()
    await rm(root, { recursive: true, force: true })
  })
  await Promise.all([mkdir(repo), mkdir(host)])
  await catalog.init((_path, name) => openInMemoryCatalog(name))
  await git(repo, "init", "--initial-branch=main")
  const commit = async (message: string) => {
    await writeFile(join(repo, "source.txt"), message)
    await git(repo, "add", "source.txt")
    await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", message)
    return git(repo, "rev-parse", "HEAD")
  }
  const base = await commit("base")
  await git(repo, "switch", "-c", "implementation")
  const first = await commit("first")
  const second = await commit("fixed after rejection")
  await git(repo, "switch", "main")

  const { id: workspaceId } = await catalog.native.createWorkspace("Review", [{ path: repo }])
  const worktrees = new ManagedSessionWorktrees(catalog.native, host)
  const source = { teamId: "team", sessionId: "owner", kind: "superAgent" as const }
  const actor = { kind: "user" as const, userId: "user", deviceId: "device" }
  const create = async (reviewRevision: string, extra: Record<string, unknown> = {}, dirtyOnCreate = false) => {
    const requestId = randomUUID()
    const snapshot = makeTestSnapshot(makeTestSessionRecord("", { workspaceId, context: "worktree" }))
    const command = { id: "cmd", method: "_deskfleet/input/submit", operationId: "", isCanonical: true, actor, sessionId: "" }
    const { agents } = makeTestOperations({ agents: {
      journal: { read: async () => snapshot, command: async (id: string) => id === command.operationId ? command : null },
      handle: async (method: string, params: Record<string, unknown>, caller: AgentActor) => {
        if (method === "_deskfleet/session/create") {
          const tree = await worktrees.create(workspaceId, undefined, undefined, params.baseRevisions as GitPreparedRevision[])
          snapshot.session.id = tree.id
          if (dirtyOnCreate) await writeFile(join(tree.worktree.directories[0]!.path, "untracked"), "dirty")
        } else if (method === "_deskfleet/input/submit") {
          const sessionId = snapshot.session.id
          Object.assign(command, { sessionId, operationId: params.operationId, actor: caller })
          snapshot.inputs.push({ id: "input", sessionId, author: caller, submissionCommandId: command.id,
            state: "delivered", turnId: "1", acceptedSeq: "1", requestedDelivery: "backlog", createdAt: "1",
            content: params.content as AgentInput["content"] })
          snapshot.turns.push({ id: "1", sessionId, initialInputId: "input", dispatchCommandId: "dispatch",
            runGeneration: 1, state: "completed", startedAt: "1" })
          return { inputId: "input", sessionId }
        }
        return snapshot
      },
    } })
    await createMcpSession(agents, { requestId, workspaceId, provider: "codex", context: "worktree",
      reviewRevision, prompt: "Inspect the revision", ...extra }, actor, source, catalog)
    const sessionId = snapshot.session.id
    const path = (await catalog.sessionWorktree(sessionId))!.directories[0]!.path
    const proof = (inputId = "input") => deliverSessionExchange(agents, source, false, false, {
      sessionId, exchangeId: requestId, returning: false, text: null,
      proof: { requestId, inputId, turnId: "1", checkCheckout: true },
    }, actor, catalog)
    return { path, proof, snapshot }
  }

  await assert.rejects(create("f".repeat(40)), /unavailable/)
  await assert.rejects(create(first, { baseBranch: "main" }), /no base branch/)
  await assert.rejects(create(first, {}, true), /not clean/)
  const a = await create(first)
  const b = await create(second)
  assert.notEqual(a.path, b.path)
  assert.equal(await git(repo, "rev-parse", "HEAD"), base)
  assert.equal(await git(a.path, "rev-parse", "HEAD"), first)
  assert.equal(await git(b.path, "rev-parse", "HEAD"), second)
  await assert.rejects(b.proof("unrelated"), /do not match/)
  // A failed inspection must leave the callback eligible for delivery.
  // The server persists the first successful proof, even a negative one.
  t.mock.method(catalog, "sessionWorktree", async () => { throw new GitTimeoutError() }, { times: 1 })
  await assert.rejects(a.proof(), GitTimeoutError)
  assert.deepEqual(await a.proof(), { authorized: true, checkoutRevision: first })
  // A directory outside a repository is a completed negative inspection.
  // It must still deliver the worker report, with no commit attached.
  const tree = (await catalog.sessionWorktree(a.snapshot.session.id))!
  const outside = join(root, "no-git")
  await mkdir(outside)
  t.mock.method(catalog, "sessionWorktree", async () => ({
    ...tree, directories: [{ ...tree.directories[0]!, path: outside }],
  }), { times: 1 })
  assert.deepEqual(await a.proof(), { authorized: true })
  assert.deepEqual(await b.proof(), { authorized: true, checkoutRevision: second })
  await writeFile(join(b.path, "untracked"), "dirty")
  assert.deepEqual(await b.proof(), { authorized: true })
  await rm(join(b.path, "untracked"))
  await writeFile(join(b.path, "source.txt"), "dirty")
  assert.deepEqual(await b.proof(), { authorized: true })
  await git(b.path, "add", "source.txt")
  assert.deepEqual(await b.proof(), { authorized: true })
  a.snapshot.turns.push({ ...a.snapshot.turns[0]!, id: "2" })
  assert.deepEqual(await a.proof(), { authorized: true })
})
