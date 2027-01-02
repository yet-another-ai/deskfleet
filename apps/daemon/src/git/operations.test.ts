import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { promisify } from "node:util"
import { GIT_CONFLICTS_UNRESOLVED_CODE, GIT_WORKSPACE_UNTRUSTED_CODE } from "@deskfleet/protocol/git"
import { GitInspection } from "./inspection.ts"
import { GitOperations } from "./operations.ts"
import { GitWatch } from "./watch.ts"

const execute = promisify(execFile)
const git = async (root: string, ...args: string[]) => (await execute("git", ["-C", root, ...args], { encoding: "utf8" })).stdout.trimEnd()

async function fixture(context: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-ops-")))
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  return root
}

async function initRepo(root: string, initial = true): Promise<void> {
  await mkdir(root, { recursive: true })
  await git(root, "init", "--initial-branch=main")
  await git(root, "config", "core.autocrlf", "false")
  await git(root, "config", "user.name", "deskfleet test")
  await git(root, "config", "user.email", "test@example.invalid")
  await git(root, "config", "commit.gpgsign", "false")
  if (initial) {
    await writeFile(join(root, "source.txt"), "initial\n")
    await git(root, "add", ".")
    await git(root, "commit", "--no-gpg-sign", "-m", "initial")
  }
}

test("stage and unstage manage tracked and untracked files including unborn HEAD", async context => {
  const root = await fixture(context)
  await initRepo(root, false)
  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)

  await writeFile(join(root, "first.txt"), "one\n")
  await writeFile(join(root, "second.txt"), "two\n")
  let snapshot = await inspection.status("1", [root], true)
  const repoId = snapshot.repositories[0]!.id
  assert.equal(snapshot.repositories[0]!.head, null)
  assert.deepEqual(snapshot.repositories[0]!.changes.map(c => `${c.kind}:${c.path}`).sort(), ["untracked:first.txt", "untracked:second.txt"])

  await ops.stage({ sessionId: "1", repositoryId: repoId, paths: ["first.txt"] }, [root])
  snapshot = await inspection.status("1", [root], true)
  assert.deepEqual(snapshot.repositories[0]!.changes.map(c => `${c.kind}:${c.path}`).sort(), ["staged:first.txt", "untracked:second.txt"])

  // Unstage on unborn HEAD falls back to git rm --cached without deleting the working file.
  await ops.unstage({ sessionId: "1", repositoryId: repoId, paths: ["first.txt"] }, [root])
  snapshot = await inspection.status("1", [root], true)
  assert.deepEqual(snapshot.repositories[0]!.changes.map(c => `${c.kind}:${c.path}`).sort(), ["untracked:first.txt", "untracked:second.txt"])
  assert.equal(await readFile(join(root, "first.txt"), "utf8"), "one\n")

  await ops.stage({ sessionId: "1", repositoryId: repoId, all: true }, [root])
  const committed = await ops.commit({ sessionId: "1", repositoryId: repoId, message: "feat: first commit" }, [root], true)
  assert.ok(committed.oid)
  assert.match(committed.oid, /^[0-9a-f]{40,}$/u)
  assert.equal(committed.summary, "feat: first commit")

  await writeFile(join(root, "first.txt"), "updated\n")
  await ops.stage({ sessionId: "1", repositoryId: repoId, paths: ["first.txt"] }, [root])
  snapshot = await inspection.status("1", [root], true)
  assert.deepEqual(snapshot.repositories[0]!.changes.map(c => `${c.kind}:${c.path}`), ["staged:first.txt"])

  await ops.unstage({ sessionId: "1", repositoryId: repoId, all: true }, [root])
  snapshot = await inspection.status("1", [root], true)
  assert.deepEqual(snapshot.repositories[0]!.changes.map(c => `${c.kind}:${c.path}`), ["unstaged:first.txt"])

  // Unstaging a staged rename with [previousPath, path] clears both sides from the index.
  await git(root, "checkout", "--", "first.txt")
  await git(root, "mv", "first.txt", "renamed.txt")
  snapshot = await inspection.status("1", [root], true)
  const renamed = snapshot.repositories[0]!.changes.find(c => c.kind === "staged" && c.status === "renamed")
  assert.ok(renamed)
  assert.equal(renamed.previousPath, "first.txt")
  assert.equal(renamed.path, "renamed.txt")
  await ops.unstage({ sessionId: "1", repositoryId: repoId, paths: [renamed.previousPath!, renamed.path] }, [root])
  snapshot = await inspection.status("1", [root], true)
  assert.equal(snapshot.repositories[0]!.changes.some(c => c.kind === "staged"), false)
})

test("commit and push require a trusted workspace and execute local hooks when trusted", async context => {
  const base = await fixture(context)
  const root = join(base, "repo")
  const remote = join(base, "remote.git")
  await initRepo(root)
  await mkdir(remote, { recursive: true })
  await git(remote, "init", "--bare", "--initial-branch=main")
  await git(root, "remote", "add", "origin", remote)

  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)
  const snapshot = await inspection.status("1", [root], true)
  const repoId = snapshot.repositories[0]!.id

  await writeFile(join(root, "source.txt"), "changed\n")
  await ops.stage({ sessionId: "1", repositoryId: repoId, paths: ["source.txt"] }, [root])

  await assert.rejects(
    ops.commit({ sessionId: "1", repositoryId: repoId, message: "blocked" }, [root], false),
    new RegExp(GIT_WORKSPACE_UNTRUSTED_CODE),
  )
  await assert.rejects(
    ops.push({ sessionId: "1", repositoryId: repoId }, [root], false),
    new RegExp(GIT_WORKSPACE_UNTRUSTED_CODE),
  )

  // Install a local pre-commit hook that writes a marker file when executed.
  const marker = join(base, "hook-ran.txt").replace(/\\/gu, "/")
  const hookPath = join(root, ".git", "hooks", "pre-commit")
  await writeFile(hookPath, `#!/bin/sh\necho "ran" > "${marker}"\n`)
  await chmod(hookPath, 0o755)

  const result = await ops.commit({ sessionId: "1", repositoryId: repoId, message: "feat: with hook" }, [root], true)
  assert.equal(result.summary, "feat: with hook")
  assert.equal((await readFile(join(base, "hook-ran.txt"), "utf8")).trim(), "ran")

  const pushed = await ops.push({ sessionId: "1", repositoryId: repoId }, [root], true)
  assert.equal(pushed.remote, "origin")
  assert.equal(pushed.branch, "main")

  const afterPush = await inspection.status("1", [root], true)
  assert.equal(afterPush.repositories[0]!.upstream, "origin/main")
  assert.equal(afterPush.repositories[0]!.ahead, 0)
  assert.equal(afterPush.repositories[0]!.behind, 0)

  // Make one more local commit and verify ahead count updates.
  await writeFile(join(root, "source.txt"), "ahead\n")
  await ops.stage({ sessionId: "1", repositoryId: repoId, all: true }, [root])
  await ops.commit({ sessionId: "1", repositoryId: repoId, message: "feat: local ahead" }, [root], true)
  const aheadStatus = await inspection.status("1", [root], true)
  assert.equal(aheadStatus.repositories[0]!.ahead, 1)
  assert.equal(aheadStatus.repositories[0]!.behind, 0)
})

test("a successful commit survives a failed HEAD lookup", async context => {
  const root = await fixture(context)
  await initRepo(root)
  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)
  const repo = (await inspection.status("1", [root])).repositories[0]!
  const target = { sessionId: "1", repositoryId: repo.id }
  // Make the post-commit log read fail without erasing the commit on main.
  const hook = join(root, ".git", "hooks", "post-commit")
  await writeFile(hook, "#!/bin/sh\ngit symbolic-ref HEAD refs/heads/unborn\n")
  await chmod(hook, 0o755)
  await writeFile(join(root, "source.txt"), "updated\n")
  await ops.stage({ ...target, all: true }, [root])
  const result = await ops.commit({ ...target, message: "saved locally" }, [root], true)
  assert.equal(await git(root, "log", "main", "-1", "--format=%s"), "saved locally")
  assert.equal(result.oid, null)
})

test("a failed commit refreshes cached hook edits and allows the next write", async context => {
  const root = await fixture(context)
  await initRepo(root)
  await writeFile(join(root, "source.txt"), "changed\n")
  await git(root, "add", "source.txt")
  const hook = join(root, ".git", "hooks", "pre-commit")
  await writeFile(hook, "#!/bin/sh\necho edit > hook.txt\necho rejected >&2\nexit 1\n")
  await chmod(hook, 0o755)

  // Keep the status cache active without OS events masking a missed invalidation.
  context.mock.method(GitWatch.prototype, "start", async () => {})
  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)
  context.after(await inspection.watch([root], () => {}))
  const status = async () => (await inspection.status("1", [root])).repositories[0]!
  const target = { sessionId: "1", repositoryId: (await status()).id }

  await assert.rejects(ops.commit({ ...target, message: "blocked" }, [root], true), /rejected/u)
  assert.equal((await status()).changes.find(file => file.path === "hook.txt")?.kind, "untracked")
  await ops.stage({ ...target, paths: ["hook.txt"] }, [root])
  assert.equal((await status()).changes.find(file => file.path === "hook.txt")?.kind, "staged")
})

test("write preconditions reject a branch switch and a moved tip inside the repository queue", async context => {
  const base = await fixture(context)
  const root = join(base, "repo"), remote = join(base, "remote.git")
  await initRepo(root)
  await git(base, "init", "--bare", "--initial-branch=main", remote)
  await git(root, "remote", "add", "origin", remote)
  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)
  const { id: repositoryId, head, branch } = (await inspection.status("1", [root], true)).repositories[0]!
  const target = { sessionId: "1", repositoryId, expectedCheckout: { branch, head } }
  await writeFile(join(root, "source.txt"), "changed\n")
  await git(root, "switch", "-c", "other")
  await assert.rejects(ops.stage({ ...target, all: true }, [root]), /checkout changed/)
  await git(root, "switch", "main")
  await ops.stage({ ...target, all: true }, [root])
  const result = await ops.commit({ ...target, message: "new tip" }, [root], true)
  await assert.rejects(ops.push(target, [root], true), /checkout changed/)
  assert.equal(await git(remote, "branch", "--list"), "")
  await ops.push({ ...target, expectedCheckout: { branch, head: result.oid } }, [root], true)
  assert.equal(await git(remote, "rev-parse", "main"), result.oid)
})

test("stage rejects path traversal and foreign repositories", async context => {
  const root = await fixture(context)
  await initRepo(root)
  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)
  const repoId = (await inspection.status("1", [root], true)).repositories[0]!.id

  await assert.rejects(
    ops.stage({ sessionId: "1", repositoryId: repoId, paths: ["../escape.txt"] }, [root]),
    /Invalid Git file path/u,
  )
  await assert.rejects(
    ops.stage({ sessionId: "1", repositoryId: "unknown-repo", all: true }, [root]),
    /Repository does not belong/u,
  )
})

test("fetch and two-step fast-forward pull update tracking branch and enforce remote policy", async context => {
  const base = await fixture(context)
  const root = join(base, "repo")
  const peer = join(base, "peer")
  const remote = join(base, "remote.git")
  await initRepo(root)
  await git(base, "init", "--bare", "--initial-branch=main", remote)
  await git(root, "remote", "add", "origin", remote)
  await git(root, "push", "-u", "origin", "main")

  await git(base, "clone", "--branch", "main", remote, peer)
  await git(peer, "config", "user.name", "peer")
  await git(peer, "config", "user.email", "peer@example.invalid")
  await git(peer, "config", "commit.gpgsign", "false")
  await writeFile(join(peer, "remote-new.txt"), "from peer\n")
  await git(peer, "add", "remote-new.txt")
  await git(peer, "commit", "-m", "feat: upstream commit")
  const upstreamOid = await git(peer, "rev-parse", "HEAD")
  await git(peer, "push", "origin", "main")

  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)
  const repoId = (await inspection.status("1", [root], true)).repositories[0]!.id

  await ops.fetch({ sessionId: "1", repositoryId: repoId }, [root])
  assert.equal((await inspection.status("1", [root], true)).repositories[0]!.behind, 1)

  const pulled = await ops.pull({ sessionId: "1", repositoryId: repoId }, [root])
  assert.equal(pulled.head, upstreamOid)
  assert.equal(await readFile(join(root, "remote-new.txt"), "utf8"), "from peer\n")
  assert.equal((await inspection.status("1", [root], true)).repositories[0]!.behind, 0)

  // Diverged history rejects fast-forward pull cleanly without starting a conflicted merge.
  await writeFile(join(peer, "remote-new.txt"), "peer v2\n")
  await git(peer, "commit", "-am", "feat: peer diverge")
  await git(peer, "push", "origin", "main")
  await writeFile(join(root, "local-only.txt"), "local diverge\n")
  await git(root, "add", "local-only.txt")
  await git(root, "commit", "-m", "feat: local diverge")

  await assert.rejects(ops.pull({ sessionId: "1", repositoryId: repoId }, [root]))
  assert.equal((await inspection.status("1", [root], true)).repositories[0]!.operationState, null)

  // A local-tracking branch (branch.<name>.remote = ".") must not silently pull from origin.
  await git(root, "config", "branch.main.remote", ".")
  await assert.rejects(ops.pull({ sessionId: "1", repositoryId: repoId }, [root]), /no upstream tracking branch/iu)
  await git(root, "config", "branch.main.remote", "origin")

  // Local-remote policy inspection runs on pull because pull executes an explicit fetch step.
  await git(remote, "config", "uploadpack.packObjectsHook", "sh -c 'exit 1'")
  await assert.rejects(ops.pull({ sessionId: "1", repositoryId: repoId }, [root]))
})

test("discard reverts unstaged edits, safely unlinks untracked entries, blocks symlink-parent escapes, and aborts active merges", async context => {
  const base = await fixture(context)
  const root = join(base, "repo")
  const outside = join(base, "outside")
  await initRepo(root)
  await mkdir(outside, { recursive: true })
  const outsideVictim = join(outside, "victim.txt")
  await writeFile(outsideVictim, "keep me\n")

  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)
  const repoId = (await inspection.status("1", [root], true)).repositories[0]!.id

  // Revert unstaged tracked edit and clean intent-to-add (`git add -N`) entries.
  await writeFile(join(root, "source.txt"), "dirty edit\n")
  await ops.discard({ sessionId: "1", repositoryId: repoId, path: "source.txt", kind: "unstaged" }, [root])
  assert.equal(await readFile(join(root, "source.txt"), "utf8"), "initial\n")

  await writeFile(join(root, "intent.txt"), "intent-to-add\n")
  await git(root, "add", "-N", "intent.txt")
  await ops.discard({ sessionId: "1", repositoryId: repoId, path: "intent.txt", kind: "unstaged" }, [root])
  await assert.rejects(lstat(join(root, "intent.txt")), { code: "ENOENT" })
  assert.deepEqual((await inspection.status("1", [root], true)).repositories[0]!.changes, [])

  // Delete untracked regular file and untracked symlink (preserving symlink target).
  await writeFile(join(root, "scratch.txt"), "temp\n")
  await symlink(outsideVictim, join(root, "link-to-outside"))
  await ops.discard({ sessionId: "1", repositoryId: repoId, path: "scratch.txt", kind: "untracked" }, [root])
  await ops.discard({ sessionId: "1", repositoryId: repoId, path: "link-to-outside", kind: "untracked" }, [root])
  await assert.rejects(lstat(join(root, "scratch.txt")), { code: "ENOENT" })
  await assert.rejects(lstat(join(root, "link-to-outside")), { code: "ENOENT" })
  assert.equal(await readFile(outsideVictim, "utf8"), "keep me\n")

  // Block discarding through a symlink parent directory inside root.
  await symlink(outside, join(root, "escaped-dir"))
  await assert.rejects(
    ops.discard({ sessionId: "1", repositoryId: repoId, path: "escaped-dir/victim.txt", kind: "untracked" }, [root]),
    /symlink/iu,
  )
  await rm(join(root, "escaped-dir"), { force: true })
  assert.equal(await readFile(outsideVictim, "utf8"), "keep me\n")

  // Reject discarding a dirty gitlink submodule or trailing-slash nested repository path instead of silently no-oping.
  const subSource = join(base, "sub-source")
  await initRepo(subSource)
  await git(root, "-c", "protocol.file.allow=always", "submodule", "add", subSource, "sub")
  await git(root, "commit", "-m", "add submodule")
  await writeFile(join(root, "sub", "source.txt"), "submodule dirty\n")
  await assert.rejects(
    ops.discard({ sessionId: "1", repositoryId: repoId, path: "sub", kind: "unstaged" }, [root]),
    /Git submodule/iu,
  )
  assert.equal(await readFile(join(root, "sub", "source.txt"), "utf8"), "submodule dirty\n")
  await git(join(root, "sub"), "checkout", "--", "source.txt")
  await assert.rejects(
    ops.discard({ sessionId: "1", repositoryId: repoId, path: "nested-repo/", kind: "untracked" }, [root]),
    /Invalid Git file path/iu,
  )

  // Reject discarding an unresolved merge conflict, then abort the in-progress merge cleanly.
  await git(root, "checkout", "-b", "incoming")
  await writeFile(join(root, "source.txt"), "incoming line\n")
  await git(root, "commit", "-am", "incoming change")
  await git(root, "checkout", "main")
  await writeFile(join(root, "source.txt"), "main line\n")
  await git(root, "commit", "-am", "main change")
  await assert.rejects(git(root, "merge", "--no-commit", "incoming"))

  await assert.rejects(
    ops.discard({ sessionId: "1", repositoryId: repoId, path: "source.txt", kind: "unstaged" }, [root]),
    /unresolved merge conflict/iu,
  )
  const aborted = await ops.abort({ sessionId: "1", repositoryId: repoId }, [root])
  assert.equal(aborted.operation, "merge")
  const afterAbort = (await inspection.status("1", [root], true)).repositories[0]!
  assert.equal(afterAbort.operationState, null)
  assert.equal(afterAbort.changes.some(c => c.status === "conflicted"), false)
})

test("a resolved merge on the same HEAD invalidates pending stage-all and commit requests", async context => {
  const root = await fixture(context)
  await initRepo(root)
  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)
  const repo = (await inspection.status("1", [root])).repositories[0]!
  const request = {
    sessionId: "1", repositoryId: repo.id,
    expectedCheckout: { branch: repo.branch, head: repo.head, operationState: null },
  }
  await git(root, "switch", "-c", "incoming")
  await git(root, "commit", "--allow-empty", "-m", "incoming")
  await git(root, "switch", "main")
  await git(root, "merge", "--no-ff", "--no-commit", "incoming")
  await writeFile(join(root, "unrelated.txt"), "keep out of merge")
  await assert.rejects(ops.stage({ ...request, all: true }, [root]), /checkout changed/u)
  await assert.rejects(ops.commit({ ...request, message: "stale" }, [root], true), /checkout changed/u)
  assert.equal(await git(root, "diff", "--cached", "--name-only"), "")
  assert.equal(await git(root, "rev-parse", "HEAD"), repo.head)
})

test("blocks bulk-stage and commit on unresolved merge conflicts while allowing single-file resolution", async context => {
  const root = await fixture(context)
  await initRepo(root)
  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)
  const repoId = (await inspection.status("1", [root], true)).repositories[0]!.id

  await git(root, "checkout", "-b", "incoming")
  await writeFile(join(root, "source.txt"), "incoming line\n")
  await git(root, "commit", "-am", "incoming change")

  await git(root, "checkout", "main")
  await writeFile(join(root, "source.txt"), "main line\n")
  await git(root, "commit", "-am", "main change")

  await assert.rejects(git(root, "merge", "--no-commit", "incoming"))
  await writeFile(join(root, "notes.txt"), "extra unstaged\n")

  await assert.rejects(
    ops.stage({ sessionId: "1", repositoryId: repoId, all: true }, [root]),
    new RegExp(GIT_CONFLICTS_UNRESOLVED_CODE),
  )
  await assert.rejects(
    ops.commit({ sessionId: "1", repositoryId: repoId, message: "should block" }, [root], true),
    new RegExp(GIT_CONFLICTS_UNRESOLVED_CODE),
  )

  // Resolve file manually, stage that single file, and commit cleanly.
  await rm(join(root, "notes.txt"), { force: true })
  await writeFile(join(root, "source.txt"), "resolved cleanly\n")
  await ops.stage({ sessionId: "1", repositoryId: repoId, paths: ["source.txt"] }, [root])
  const committed = await ops.commit({ sessionId: "1", repositoryId: repoId, message: "merge: resolve source.txt" }, [root], true)
  assert.equal(committed.summary, "merge: resolve source.txt")
  assert.equal(await git(root, "show", "HEAD:source.txt"), "resolved cleanly")
})

test("hookless trust policy commits and pushes without executing local Git hooks", async context => {
  const base = await fixture(context)
  const root = join(base, "repo")
  const remote = join(base, "remote.git")
  await initRepo(root)
  await mkdir(remote, { recursive: true })
  await git(remote, "init", "--bare", "--initial-branch=main")
  await git(root, "remote", "add", "origin", remote)

  const preCommitMarker = join(base, "pre-commit-ran.txt").replace(/\\/gu, "/")
  const prePushMarker = join(base, "pre-push-ran.txt").replace(/\\/gu, "/")
  await writeFile(join(root, ".git", "hooks", "pre-commit"), `#!/bin/sh\necho "bad" > "${preCommitMarker}"\nexit 1\n`)
  await writeFile(join(root, ".git", "hooks", "pre-push"), `#!/bin/sh\necho "bad" > "${prePushMarker}"\nexit 1\n`)
  await chmod(join(root, ".git", "hooks", "pre-commit"), 0o755)
  await chmod(join(root, ".git", "hooks", "pre-push"), 0o755)

  const inspection = new GitInspection()
  const ops = new GitOperations(inspection)
  const repoId = (await inspection.status("1", [root], true)).repositories[0]!.id

  await writeFile(join(root, "source.txt"), "directory session edit\n")
  await ops.stage({ sessionId: "1", repositoryId: repoId, paths: ["source.txt"] }, [root])

  const hookless = { allowWrite: true, allowHooks: false }
  const committed = await ops.commit({ sessionId: "1", repositoryId: repoId, message: "feat: hookless commit" }, [root], hookless)
  assert.equal(committed.summary, "feat: hookless commit")
  const pushed = await ops.push({ sessionId: "1", repositoryId: repoId }, [root], hookless)
  assert.equal(pushed.branch, "main")

  await assert.rejects(lstat(join(base, "pre-commit-ran.txt")), { code: "ENOENT" })
  await assert.rejects(lstat(join(base, "pre-push-ran.txt")), { code: "ENOENT" })
  assert.equal(await git(remote, "rev-parse", "main"), committed.oid)
})
