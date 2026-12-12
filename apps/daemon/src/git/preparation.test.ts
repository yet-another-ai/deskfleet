import assert from "node:assert/strict"
import childProcess, { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { promisify } from "node:util"
import { inspectCleanupFile, removeConfirmedFile } from "./preparation-cleanup.ts"
import { prepareGitWorkspace } from "./preparation.ts"

const execute = promisify(execFile)
const git = async (root: string, ...args: string[]) => (await execute("git", ["-C", root, ...args], {
  encoding: "utf8", windowsHide: true,
})).stdout.trimEnd()

async function fixture(context: TestContext): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-preparation-")))
  context.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function repository(directory: string, name = "repo", branch = "main") {
  const remote = join(directory, `${name}.git`)
  const writer = join(directory, `${name}-writer`)
  const source = join(directory, name)
  await git(directory, "init", "--bare", `--initial-branch=${branch}`, remote)
  // Configure line endings before checkout so Windows host defaults cannot make
  // the fixture dirty when LF assertions and subsequent Git commands run.
  await git(directory, "clone", "--config", "core.autocrlf=false", remote, writer)
  await mkdir(join(writer, "nested"))
  await writeFile(join(writer, "source.txt"), "initial\n")
  await writeFile(join(writer, "nested", "file.txt"), "nested\n")
  await commit(writer, "initial")
  await git(writer, "push", "origin", branch)
  await git(directory, "clone", "--config", "core.autocrlf=false", remote, source)
  const initial = await git(source, "rev-parse", "HEAD")
  return { source, writer, remote, initial, branch }
}

async function commit(root: string, message: string): Promise<string> {
  await git(root, "add", ".")
  await git(root, "-c", "user.name=deskfleet test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", message)
  return git(root, "rev-parse", "HEAD")
}

async function advance(repo: Awaited<ReturnType<typeof repository>>, path = "source.txt", content = "latest\n"): Promise<string> {
  await writeFile(join(repo.writer, path), content)
  const revision = await commit(repo.writer, "remote update")
  await git(repo.writer, "push", "origin", repo.branch)
  return revision
}

function mockRemote(context: TestContext, operation: "ls-remote" | "fetch", failures = Infinity, stderr?: string) {
  const original = execFile
  let attempts = 0
  const mock = context.mock.method(childProcess, "execFile", (...args: Parameters<typeof execFile>) => {
    if (args[0] !== "git" || !args[1]?.includes(operation)) return original(...args)
    if (++attempts > failures) return original(...args)
    const callback = args[3] as (error: Error, stdout: string, stderr: string) => void
    const error = Object.assign(new Error(`Command failed: git ${args[1].join(" ")}\n`), stderr !== undefined
      ? { killed: false, code: 128, signal: null }
      : { killed: true, code: null, signal: "SIGTERM" })
    queueMicrotask(() => callback(error, "", stderr ?? ""))
    return { stdin: null } as ReturnType<typeof execFile>
  })
  syncBuiltinESMExports()
  context.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  return () => attempts
}

test("preparation skips fetch only when the live default branch and its tracking commit match", async context => {
  const repo = await repository(await fixture(context))
  const fetches = mockRemote(context, "fetch", 0)
  const directories = [{ path: repo.source }]

  const current = await prepareGitWorkspace("1", directories, "worktree")
  assert.equal(current.status, "ready")
  assert.deepEqual(current.baseRevisions, [{ path: repo.source, revision: repo.initial }])
  assert.equal(fetches(), 0)

  // A new default branch at the same commit still needs its own tracking ref.
  await git(repo.remote, "branch", "trunk", repo.initial)
  await git(repo.remote, "symbolic-ref", "HEAD", "refs/heads/trunk")
  const changed = await prepareGitWorkspace("1", directories, "worktree")
  assert.equal(changed.status, "ready")
  assert.equal(changed.repositories[0]?.branch, "trunk")
  assert.equal(fetches(), 1)
  assert.equal(await git(repo.source, "rev-parse", "origin/trunk"), repo.initial)
})

test("preparation retries a timed-out default branch query and pins the latest remote commit", async context => {
  const repo = await repository(await fixture(context))
  const revision = await advance(repo)
  const attempts = mockRemote(context, "ls-remote", 1)

  const result = await prepareGitWorkspace("1", [{ path: repo.source }], "worktree")

  assert.equal(attempts(), 2)
  assert.equal(result.status, "ready")
  assert.deepEqual(result.baseRevisions, [{ path: repo.source, revision }])
})

test("an expired queued request reports a preparation timeout before contacting the remote", async context => {
  const repo = await repository(await fixture(context))
  const attempts = mockRemote(context, "ls-remote")
  let now = 0
  context.mock.method(performance, "now", () => now)
  const pending = prepareGitWorkspace("1", [{ path: repo.source }], "directory")
  now += 51_000
  assert.deepEqual(await pending, { status: "preparation_timeout" })
  assert.equal(attempts(), 0)
})

for (const [queuedMs, expectedAttempts] of [[30_000, 1], [25_000, 2]] as const) {
  test(`a ${queuedMs / 1000}s queue delay leaves insufficient time for a full ls-remote retry`, async context => {
    const repo = await repository(await fixture(context))
    const attempts = mockRemote(context, "ls-remote")
    let queued = 0
    // The first query consumes its full 20s, leaving zero or five seconds for a retry.
    context.mock.method(performance, "now", () => queued + attempts() * 20_000)
    const pending = prepareGitWorkspace("1", [{ path: repo.source }], "worktree")
    queued = queuedMs
    assert.deepEqual(await pending, { status: "preparation_timeout" })
    assert.equal(attempts(), expectedAttempts)
  })
}

for (const operation of ["ls-remote", "fetch"] as const) {
  test(`${operation} reports a preparation timeout when queueing shortens its first attempt`, async context => {
    const repo = await repository(await fixture(context))
    if (operation === "fetch") await advance(repo)
    const attempts = mockRemote(context, operation)
    let now = 0
    context.mock.method(performance, "now", () => now)
    const pending = prepareGitWorkspace("1", [{ path: repo.source }], "worktree")
    now = 45_000
    assert.deepEqual(await pending, { status: "preparation_timeout" })
    assert.equal(attempts(), 1)
  })

  test(`a persistent ${operation} timeout leaves edits intact and never prepares from cached refs`, async context => {
    const repo = await repository(await fixture(context))
    await advance(repo)
    await git(repo.source, "switch", "-c", "feature")
    await writeFile(join(repo.source, "source.txt"), "unfinished\n")
    const attempts = mockRemote(context, operation)

    const result = await prepareGitWorkspace("1", [{ path: repo.source }], "directory")

    assert.deepEqual(result, { status: "remote_timeout", root: repo.source, remote: "origin", operation })
    assert.equal(attempts(), operation === "ls-remote" ? 2 : 1)
    assert.equal(await git(repo.source, "branch", "--show-current"), "feature")
    assert.equal(await git(repo.source, "rev-parse", "origin/main"), repo.initial)
    assert.equal(await readFile(join(repo.source, "source.txt"), "utf8"), "unfinished\n")
  })
}

for (const stderr of ["Permission denied (publickey).", ""]) {
  test(`preparation reports ${stderr ? "permission errors" : "silent failures"} without retrying or exposing the command`, async context => {
    const repo = await repository(await fixture(context))
    const attempts = mockRemote(context, "ls-remote", Infinity, stderr)
    await assert.rejects(prepareGitWorkspace("1", [{ path: repo.source }], "worktree"), {
      message: `${repo.source}: ${stderr || "git ls-remote exited with code 128"}`,
    })
    assert.equal(attempts(), 1)
  })
}

test("worktree preparation pins the latest default commit while preserving the source branch and all edits", async context => {
  const repo = await repository(await fixture(context))
  await git(repo.source, "switch", "-c", "feature")
  await writeFile(join(repo.source, "source.txt"), "unfinished\n")
  await writeFile(join(repo.source, "notes.txt"), "personal notes\n")
  const before = await git(repo.source, "status", "--porcelain=v1")
  const revision = await advance(repo)

  const result = await prepareGitWorkspace("1", [{ path: repo.source }], "worktree")

  assert.equal(result.status, "ready")
  assert.equal(result.context, "worktree")
  assert.equal(result.repositories[0]?.branch, "main")
  assert.deepEqual(result.baseRevisions, [{ path: repo.source, revision }])
  assert.equal(await git(repo.source, "branch", "--show-current"), "feature")
  assert.equal(await git(repo.source, "rev-parse", "HEAD"), repo.initial)
  assert.equal(await git(repo.source, "status", "--porcelain=v1"), before)
  assert.equal(await readFile(join(repo.source, "source.txt"), "utf8"), "unfinished\n")
  assert.equal(await readFile(join(repo.source, "notes.txt"), "utf8"), "personal notes\n")
})

test("clean directory preparation switches to the default branch and fast-forwards to its latest commit", async context => {
  const repo = await repository(await fixture(context))
  await git(repo.source, "switch", "-c", "finished-task")
  const revision = await advance(repo)

  const result = await prepareGitWorkspace("1", [{ path: repo.source }], "directory")

  assert.equal(result.status, "ready")
  assert.equal(result.confirmationToken, undefined)
  assert.equal(await git(repo.source, "branch", "--show-current"), "main")
  assert.equal(await git(repo.source, "rev-parse", "HEAD"), revision)
  assert.equal(await readFile(join(repo.source, "source.txt"), "utf8"), "latest\n")
})

test("directory changes remain intact until their confirmation is submitted and untracked files survive", async context => {
  const repo = await repository(await fixture(context))
  await git(repo.source, "switch", "-c", "feature")
  await writeFile(join(repo.source, "source.txt"), "staged\n")
  await git(repo.source, "add", "source.txt")
  await writeFile(join(repo.source, "source.txt"), "unstaged\n")
  await writeFile(join(repo.source, "notes.txt"), "keep me\n")
  const before = await git(repo.source, "status", "--porcelain=v1")
  const revision = await advance(repo)

  const preview = await prepareGitWorkspace("1", [{ path: repo.source }], "directory")

  assert.equal(preview.status, "confirmation_required")
  assert.ok(preview.confirmationToken)
  assert.ok(preview.repositories[0]?.changes.includes("source.txt"))
  assert.equal(await git(repo.source, "branch", "--show-current"), "feature")
  assert.equal(await git(repo.source, "status", "--porcelain=v1"), before)
  assert.equal(await readFile(join(repo.source, "source.txt"), "utf8"), "unstaged\n")

  const result = await prepareGitWorkspace("1", [{ path: repo.source }], "directory", preview.confirmationToken)

  assert.equal(result.status, "ready")
  assert.equal(await git(repo.source, "branch", "--show-current"), "main")
  assert.equal(await git(repo.source, "rev-parse", "HEAD"), revision)
  assert.equal(await git(repo.source, "diff", "--name-only", "HEAD"), "")
  assert.equal(await readFile(join(repo.source, "notes.txt"), "utf8"), "keep me\n")
})

test("changing an already listed file invalidates its discard confirmation", async context => {
  const repo = await repository(await fixture(context))
  await writeFile(join(repo.source, "source.txt"), "first edit\n")
  const preview = await prepareGitWorkspace("1", [{ path: repo.source }], "directory")
  assert.equal(preview.status, "confirmation_required")
  await writeFile(join(repo.source, "source.txt"), "second edit\n")

  const result = await prepareGitWorkspace("1", [{ path: repo.source }], "directory", preview.confirmationToken)

  assert.equal(result.status, "confirmation_required")
  assert.ok(result.confirmationToken)
  assert.notEqual(result.confirmationToken, preview.confirmationToken)
  assert.equal(await readFile(join(repo.source, "source.txt"), "utf8"), "second edit\n")
})

test("a diverged local default branch is rejected before discarding current edits", async context => {
  const repo = await repository(await fixture(context))
  await writeFile(join(repo.source, "local.txt"), "local commit\n")
  const local = await commit(repo.source, "unpublished local commit")
  await git(repo.source, "switch", "-c", "feature")
  await writeFile(join(repo.source, "source.txt"), "unfinished work\n")
  await advance(repo)

  await assert.rejects(prepareGitWorkspace("1", [{ path: repo.source }], "directory"))

  assert.equal(await git(repo.source, "branch", "--show-current"), "feature")
  assert.equal(await git(repo.source, "rev-parse", "main"), local)
  assert.equal(await readFile(join(repo.source, "source.txt"), "utf8"), "unfinished work\n")
})

test("cleanup confirms tracked edits and deletes only the literal untracked path blocking the default branch", async context => {
  const repo = await repository(await fixture(context))
  const directories = [{ path: repo.source }]
  await git(repo.source, "switch", "-c", "feature")
  await writeFile(join(repo.source, "source.txt"), "unfinished work\n")
  await writeFile(join(repo.source, "incoming[1].txt"), "local untracked content\n")
  await writeFile(join(repo.source, "incoming1.txt"), "keep me\n")
  await writeFile(join(repo.source, ".git", "info", "exclude"), "private.cache\n")
  await writeFile(join(repo.source, "private.cache"), "ignored\n")
  const revision = await advance(repo, "incoming[1].txt", "remote tracked content\n")

  const preview = await prepareGitWorkspace("1", directories, "directory")
  assert.equal(preview.status, "cleanup_required")
  assert.ok(preview.confirmationToken)
  assert.deepEqual(preview.repositories[0]?.changes, ["source.txt"])
  assert.deepEqual(preview.repositories[0]?.untrackedToDelete, ["incoming[1].txt"])
  assert.equal(await git(repo.source, "branch", "--show-current"), "feature")
  assert.equal(await readFile(join(repo.source, "source.txt"), "utf8"), "unfinished work\n")
  assert.equal(await readFile(join(repo.source, "incoming[1].txt"), "utf8"), "local untracked content\n")

  const result = await prepareGitWorkspace("1", directories, "directory", preview.confirmationToken)
  assert.equal(result.status, "ready")
  assert.equal(await git(repo.source, "rev-parse", "HEAD"), revision)
  assert.equal(await readFile(join(repo.source, "source.txt"), "utf8"), "initial\n")
  assert.equal(await readFile(join(repo.source, "incoming[1].txt"), "utf8"), "remote tracked content\n")
  assert.equal(await readFile(join(repo.source, "incoming1.txt"), "utf8"), "keep me\n")
  assert.equal(await readFile(join(repo.source, "private.cache"), "utf8"), "ignored\n")
})

test("untracked file and directory collisions require fresh confirmation when file contents change", async context => {
  const repo = await repository(await fixture(context))
  const directories = [{ path: repo.source }]
  await writeFile(join(repo.source, "incoming-dir"), "local file\n")
  await mkdir(join(repo.source, "incoming-file"))
  const child = join(repo.source, "incoming-file", "local.txt")
  await writeFile(child, "one\n")
  await mkdir(join(repo.writer, "incoming-dir"))
  await writeFile(join(repo.writer, "incoming-dir", "remote.txt"), "remote child\n")
  await advance(repo, "incoming-file", "remote file\n")

  const preview = await prepareGitWorkspace("1", directories, "directory")
  assert.equal(preview.status, "cleanup_required")
  assert.ok(preview.confirmationToken)
  assert.deepEqual(preview.repositories[0]?.changes, [])
  assert.deepEqual(preview.repositories[0]?.untrackedToDelete?.toSorted(), ["incoming-dir", "incoming-file/local.txt"])

  await writeFile(child, "two\n")
  const updated = await prepareGitWorkspace("1", directories, "directory", preview.confirmationToken)
  assert.equal(updated.status, "cleanup_required")
  assert.ok(updated.confirmationToken)
  assert.notEqual(updated.confirmationToken, preview.confirmationToken)
  assert.equal(await readFile(child, "utf8"), "two\n")
  assert.equal(await readFile(join(repo.source, "incoming-dir"), "utf8"), "local file\n")

  const result = await prepareGitWorkspace("1", directories, "directory", updated.confirmationToken)
  assert.equal(result.status, "ready")
  assert.equal(await readFile(join(repo.source, "incoming-dir", "remote.txt"), "utf8"), "remote child\n")
  assert.equal(await readFile(join(repo.source, "incoming-file"), "utf8"), "remote file\n")
})

test("a directory replacing a tracked file must list its contents before reset", async context => {
  const repo = await repository(await fixture(context))
  const directories = [{ path: repo.source }]
  const path = join(repo.source, "source.txt")
  await rm(path)
  await mkdir(path)
  await writeFile(join(path, "child.txt"), "local child\n")

  const preview = await prepareGitWorkspace("1", directories, "directory")
  assert.equal(preview.status, "cleanup_required")
  assert.deepEqual(preview.repositories[0]?.changes, ["source.txt"])
  assert.deepEqual(preview.repositories[0]?.untrackedToDelete, ["source.txt/child.txt"])
  assert.equal(await readFile(join(path, "child.txt"), "utf8"), "local child\n")
  const result = await prepareGitWorkspace("1", directories, "directory", preview.confirmationToken)
  assert.equal(result.status, "ready")
  assert.equal(await readFile(path, "utf8"), "initial\n")
})

test("confirmed cleanup removes a blocking symlink without following it", { skip: process.platform === "win32" }, async context => {
  const directory = await fixture(context)
  const repo = await repository(directory)
  const directories = [{ path: repo.source }]
  const target = join(directory, "outside.txt")
  await writeFile(target, "untouched\n")
  await symlink(target, join(repo.source, "link.txt"))
  await advance(repo, "link.txt")

  const preview = await prepareGitWorkspace("1", directories, "directory")
  assert.equal(preview.status, "cleanup_required")
  assert.deepEqual(preview.repositories[0]?.untrackedToDelete, ["link.txt"])
  const result = await prepareGitWorkspace("1", directories, "directory", preview.confirmationToken)
  assert.equal(result.status, "ready")
  assert.equal(await readFile(join(repo.source, "link.txt"), "utf8"), "latest\n")
  assert.equal(await readFile(target, "utf8"), "untouched\n")
})

test("an approved file replaced by a directory is never cleaned recursively", async context => {
  const root = await fixture(context)
  const path = join(root, "conflict")
  await writeFile(path, "approved\n")
  const file = await inspectCleanupFile(root, "conflict")
  await rm(path)
  await mkdir(path)
  await writeFile(join(path, "new.txt"), "keep me\n")

  await assert.rejects(removeConfirmedFile(root, file), /cannot safely clean/)
  assert.equal(await readFile(join(path, "new.txt"), "utf8"), "keep me\n")
})

for (const blocker of ["ignored file", "nested repository", "bare repository"]) {
  test(`an obstructing ${blocker} cannot be discarded during preparation`, async context => {
    const repo = await repository(await fixture(context))
    const path = join(repo.source, "blocked")
    await mkdir(path)
    if (blocker === "ignored file") await writeFile(join(repo.source, ".git", "info", "exclude"), "blocked/local.txt\n")
    else await git(path, "init", ...(blocker === "bare repository" ? ["--bare"] : []))
    await writeFile(join(path, "local.txt"), "protected\n")
    await advance(repo, "blocked")

    await assert.rejects(prepareGitWorkspace("1", [{ path: repo.source }], "directory"), /blocked/)
    assert.equal(await git(repo.source, "rev-parse", "HEAD"), repo.initial)
    assert.equal(await readFile(join(path, "local.txt"), "utf8"), "protected\n")
  })
}

test("a new ignored obstruction in a second repository blocks cleanup in both", async context => {
  const directory = await fixture(context)
  const first = await repository(directory, "first")
  const second = await repository(directory, "second")
  const directories = [{ path: first.source }, { path: second.source }]
  await writeFile(join(first.source, "incoming.txt"), "keep untracked\n")
  await advance(first, "incoming.txt")
  await writeFile(join(second.source, "source.txt"), "keep tracked\n")
  await writeFile(join(second.source, ".git", "info", "exclude"), "incoming.txt\n")
  await advance(second, "incoming.txt")

  const preview = await prepareGitWorkspace("1", directories, "directory")
  assert.equal(preview.status, "cleanup_required")
  await writeFile(join(second.source, "incoming.txt"), "keep ignored\n")
  await assert.rejects(prepareGitWorkspace("1", directories, "directory", preview.confirmationToken), /incoming.txt/)
  assert.equal(await readFile(join(first.source, "incoming.txt"), "utf8"), "keep untracked\n")
  assert.equal(await readFile(join(second.source, "source.txt"), "utf8"), "keep tracked\n")
  assert.equal(await readFile(join(second.source, "incoming.txt"), "utf8"), "keep ignored\n")
})

test("incoming tracked files can share a directory with untracked and ignored siblings", async context => {
  const repo = await repository(await fixture(context))
  await mkdir(join(repo.source, "docs"))
  await writeFile(join(repo.source, "docs", "notes.txt"), "local notes\n")
  await writeFile(join(repo.source, "docs", "local.cache"), "ignored content\n")
  await writeFile(join(repo.source, ".git", "info", "exclude"), "docs/local.cache\n")
  await mkdir(join(repo.writer, "docs"))
  const revision = await advance(repo, "docs/README.md", "upstream documentation\n")

  const result = await prepareGitWorkspace("1", [{ path: repo.source }], "directory")

  assert.equal(result.status, "ready")
  assert.equal(await git(repo.source, "rev-parse", "HEAD"), revision)
  assert.equal(await readFile(join(repo.source, "docs", "README.md"), "utf8"), "upstream documentation\n")
  assert.equal(await readFile(join(repo.source, "docs", "notes.txt"), "utf8"), "local notes\n")
  assert.equal(await readFile(join(repo.source, "docs", "local.cache"), "utf8"), "ignored content\n")
})

test("worktree preparation resolves each repository default and preserves ordered directory bindings", async context => {
  const directory = await fixture(context)
  const primary = await repository(directory, "primary")
  const secondary = await repository(directory, "secondary", "trunk")
  const primaryRevision = await advance(primary)
  const secondaryRevision = await advance(secondary)
  const directories = [{ path: join(primary.source, "nested") }, { path: secondary.source }, { path: primary.source }]

  const result = await prepareGitWorkspace("1", directories, "worktree")

  assert.equal(result.status, "ready")
  assert.deepEqual(result.repositories.map(repository => repository.branch), ["main", "trunk"])
  assert.deepEqual(result.baseRevisions, [
    { path: directories[0]!.path, revision: primaryRevision },
    { path: directories[1]!.path, revision: secondaryRevision },
    { path: directories[2]!.path, revision: primaryRevision },
  ])
  assert.equal(await git(primary.source, "rev-parse", "HEAD"), primary.initial)
  assert.equal(await git(secondary.source, "rev-parse", "HEAD"), secondary.initial)
})
