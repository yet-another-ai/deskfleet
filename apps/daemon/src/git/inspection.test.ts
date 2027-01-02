import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { promisify } from "node:util"
import { detectOperationState, GitInspection } from "./inspection.ts"
import type { GitChangeKind, GitChangesMode, GitStatusSnapshot } from "@deskfleet/protocol/git"

const execute = promisify(execFile)
const git = async (root: string, ...args: string[]) => (await execute("git", ["-C", root, ...args], { encoding: "utf8" })).stdout.trimEnd()
const inspection = new GitInspection()

async function fixture(context: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-")))
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  return root
}

async function repository(root: string, initial = true): Promise<void> {
  await mkdir(root, { recursive: true })
  await git(root, "init", "--initial-branch=main")
  await git(root, "config", "core.autocrlf", "false")
  await git(root, "config", "user.name", "deskfleet test")
  await git(root, "config", "user.email", "test@example.invalid")
  if (initial) {
    await writeFile(join(root, "source.txt"), "first\nsecond\n")
    await git(root, "add", ".")
    await git(root, "commit", "--no-gpg-sign", "-m", "initial")
  }
}

function request(snapshot: GitStatusSnapshot, path: string, kind: GitChangeKind, index = 0, mode?: GitChangesMode) {
  return { sessionId: snapshot.sessionId, repositoryId: snapshot.repositories[index]!.id, path, kind, ...(mode ? { mode } : {}) }
}

test("live inspection separates index and worktree changes and rereads selected file content", async context => {
  const root = await fixture(context)
  await repository(root)
  await writeFile(join(root, "source.txt"), "first\nstaged\n")
  await git(root, "add", "source.txt")
  await writeFile(join(root, "source.txt"), "first\nworking\n")
  const snapshot = await inspection.status("1", [root])
  const checkout = snapshot.repositories[0]!
  assert.equal(checkout.branch, "main")
  assert.equal(checkout.head, await git(root, "rev-parse", "HEAD"))
  assert.deepEqual(checkout.changes, [
    { path: "source.txt", status: "modified", kind: "staged", additions: 1, deletions: 1 },
    { path: "source.txt", status: "modified", kind: "unstaged", additions: 1, deletions: 1 },
  ])
  const staged = await inspection.diff(request(snapshot, "source.txt", "staged"), [root])
  const unstaged = await inspection.diff(request(snapshot, "source.txt", "unstaged"), [root])
  assert.match(staged.patch, /-second\n\+staged/u)
  assert.match(unstaged.patch, /-staged\n\+working/u)
  await writeFile(join(root, "source.txt"), "first\nchanged\n")
  assert.match((await inspection.diff(request(snapshot, "source.txt", "unstaged"), [root])).patch, /\+changed/u)
  assert.deepEqual((await inspection.status("1", [root])).repositories[0]!.changes, checkout.changes)
})

test("directory bindings share a checkout while independent worktrees, non-Git and missing paths stay distinct", async context => {
  const base = await fixture(context)
  const source = join(base, "source")
  const detached = join(base, "detached")
  const plain = join(base, "plain")
  await repository(source)
  await mkdir(join(source, "nested"))
  await mkdir(plain)
  await git(source, "worktree", "add", "--detach", detached, "HEAD")
  await writeFile(join(detached, "source.txt"), "session-only\n")
  const snapshot = await inspection.status("1", [join(source, "nested"), source, detached, plain, join(base, "missing")])
  assert.equal(snapshot.repositories.length, 2)
  assert.equal(snapshot.directories[0]!.repositoryId, snapshot.directories[1]!.repositoryId)
  assert.notEqual(snapshot.directories[1]!.repositoryId, snapshot.directories[2]!.repositoryId)
  assert.equal(snapshot.repositories[0]!.changes.length, 0)
  assert.equal(snapshot.repositories[1]!.branch, null)
  assert.equal(snapshot.repositories[1]!.changes.length, 1)
  assert.equal(snapshot.directories[3]!.repositoryId, null)
  assert.equal(snapshot.directories[3]!.error, undefined)
  assert.match(snapshot.directories[4]!.error!, /ENOENT/u)
})

test("linked worktree status and diffs stay on that checkout while the primary is dirty", async context => {
  const base = await fixture(context)
  const primary = join(base, "primary")
  const session = join(base, "session")
  await repository(primary)
  const head = await git(primary, "rev-parse", "HEAD")
  await git(primary, "worktree", "add", "--detach", session, head)
  await writeFile(join(primary, "source.txt"), "primary-dirty\n")
  await writeFile(join(session, "source.txt"), "session-edit\n")
  await writeFile(join(session, "only-session.txt"), "new\n")

  const primarySnapshot = await inspection.status("primary", [primary])
  const sessionSnapshot = await inspection.status("session", [session])
  assert.notEqual(primarySnapshot.repositories[0]!.id, sessionSnapshot.repositories[0]!.id)
  assert.equal(sessionSnapshot.repositories[0]!.root, await realpath(session))
  assert.equal(sessionSnapshot.repositories[0]!.head, head)
  assert.equal(sessionSnapshot.repositories[0]!.branch, null)
  assert.equal(sessionSnapshot.repositories[0]!.changes.some(change => change.path === "source.txt" && change.kind === "unstaged"), true)
  assert.equal(sessionSnapshot.repositories[0]!.changes.some(change => change.path === "only-session.txt" && change.kind === "untracked"), true)

  const sessionDiff = await inspection.diff(request(sessionSnapshot, "source.txt", "unstaged"), [session])
  assert.match(sessionDiff.patch, /\+session-edit/u)
  assert.doesNotMatch(sessionDiff.patch, /primary-dirty/u)
  const primaryDiff = await inspection.diff(request(primarySnapshot, "source.txt", "unstaged"), [primary])
  assert.match(primaryDiff.patch, /\+primary-dirty/u)
  assert.doesNotMatch(primaryDiff.patch, /session-edit/u)
})

test("subdirectory session bindings inspect the linked worktree toplevel, not the primary checkout", async context => {
  const base = await fixture(context)
  const primary = join(base, "primary")
  const session = join(base, "session")
  await mkdir(join(primary, "frontend"), { recursive: true })
  await mkdir(join(primary, "backend"), { recursive: true })
  await repository(primary, false)
  await writeFile(join(primary, "frontend", "app.ts"), "frontend-v1\n")
  await writeFile(join(primary, "backend", "api.ts"), "backend-v1\n")
  await git(primary, "add", ".")
  await git(primary, "commit", "--no-gpg-sign", "-m", "tree")
  const head = await git(primary, "rev-parse", "HEAD")
  await git(primary, "worktree", "add", "--detach", session, head)
  await writeFile(join(primary, "frontend", "app.ts"), "frontend-primary\n")
  await writeFile(join(session, "frontend", "app.ts"), "frontend-session\n")

  const bindings = [join(session, "frontend"), join(session, "backend")]
  const snapshot = await inspection.status("session", bindings)
  assert.equal(snapshot.repositories.length, 1)
  assert.equal(snapshot.repositories[0]!.root, await realpath(session))
  assert.equal(snapshot.directories[0]!.repositoryId, snapshot.directories[1]!.repositoryId)
  assert.deepEqual(snapshot.repositories[0]!.changes.map(change => change.path), ["frontend/app.ts"])
  const diff = await inspection.diff(request(snapshot, "frontend/app.ts", "unstaged"), bindings)
  assert.match(diff.patch, /-frontend-v1\n\+frontend-session/u)
  assert.doesNotMatch(diff.patch, /frontend-primary/u)
})

test("a worktree pinned to an older revision diffs against that HEAD after the primary advances", async context => {
  const base = await fixture(context)
  const primary = join(base, "primary")
  const session = join(base, "session")
  await repository(primary, false)
  await writeFile(join(primary, "source.txt"), "first\n")
  await git(primary, "add", ".")
  await git(primary, "commit", "--no-gpg-sign", "-m", "first")
  const first = await git(primary, "rev-parse", "HEAD")
  await writeFile(join(primary, "source.txt"), "second\n")
  await git(primary, "commit", "-am", "advance", "--no-gpg-sign")
  await git(primary, "worktree", "add", "--detach", session, first)
  await writeFile(join(session, "source.txt"), "from-first\n")

  const snapshot = await inspection.status("session", [session])
  assert.equal(snapshot.repositories[0]!.head, first)
  assert.notEqual(snapshot.repositories[0]!.head, await git(primary, "rev-parse", "HEAD"))
  const diff = await inspection.diff(request(snapshot, "source.txt", "unstaged"), [session])
  assert.match(diff.patch, /-first\n\+from-first/u)
  assert.doesNotMatch(diff.patch, /second/u)
})

test("host GIT_DIR and GIT_WORK_TREE do not redirect linked worktree inspection", async context => {
  const base = await fixture(context)
  const primary = join(base, "primary")
  const session = join(base, "session")
  await repository(primary)
  await git(primary, "worktree", "add", "--detach", session, "HEAD")
  await writeFile(join(primary, "source.txt"), "via-env-primary\n")
  await writeFile(join(session, "source.txt"), "via-session\n")
  const previous = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
    GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
  }
  process.env.GIT_DIR = join(primary, ".git")
  process.env.GIT_WORK_TREE = primary
  process.env.GIT_COMMON_DIR = join(primary, ".git")
  process.env.GIT_INDEX_FILE = join(primary, ".git", "index")
  try {
    const snapshot = await inspection.status("session", [session])
    assert.equal(snapshot.repositories[0]!.root, await realpath(session))
    const diff = await inspection.diff(request(snapshot, "source.txt", "unstaged"), [session])
    assert.match(diff.patch, /\+via-session/u)
    assert.doesNotMatch(diff.patch, /via-env-primary/u)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test("unborn repositories and untracked text, binary and empty files have useful previews", async context => {
  const root = await fixture(context)
  await repository(root, false)
  await writeFile(join(root, "staged.txt"), "staged before first commit\n")
  await git(root, "add", ".")
  await writeFile(join(root, "new.txt"), "first\nlast")
  await writeFile(join(root, "empty.txt"), "")
  await writeFile(join(root, "binary.bin"), Buffer.from([0, 1, 2, 3]))
  const snapshot = await inspection.status("1", [root])
  assert.equal(snapshot.repositories[0]!.head, null)
  assert.equal(snapshot.repositories[0]!.branch, "main")
  assert.equal(snapshot.repositories[0]!.error, undefined)
  assert.match((await inspection.diff(request(snapshot, "staged.txt", "staged"), [root])).patch, /\+staged before first commit/u)
  assert.match((await inspection.diff(request(snapshot, "new.txt", "untracked"), [root])).patch, /\+first\n\+last\n\\ No newline/u)
  assert.equal(snapshot.repositories[0]!.changes.find(file => file.path === "new.txt")!.additions, 2)
  assert.equal(snapshot.repositories[0]!.changes.find(file => file.path === "empty.txt")!.additions, 0)
  assert.equal((await inspection.diff(request(snapshot, "empty.txt", "untracked"), [root])).patch.includes("new file mode"), true)
  assert.equal((await inspection.diff(request(snapshot, "binary.bin", "untracked"), [root])).binary, true)
})

test("large status output preserves complete entries and supports their diffs", async context => {
  const root = await fixture(context)
  await repository(root)
  const prefix = "a".repeat(210)
  for (let start = 0; start < 10_000; start += 500) {
    await Promise.all(Array.from({ length: 500 }, (_, offset) => writeFile(join(root, `${prefix}${String(start + offset).padStart(5, "0")}`), "new\n")))
  }
  const snapshot = await inspection.status("1", [root])
  const checkout = snapshot.repositories[0]!
  assert.match(checkout.error!, /too many changes/u)
  assert.ok(checkout.changes.length > 0 && checkout.changes.length < 10_000)
  assert.ok(checkout.changes.every(change => change.path.length === 215))
  const first = checkout.changes[0]!
  assert.match((await inspection.diff(request(snapshot, first.path, "untracked"), [root])).patch, /\+new/u)
})

test("renames, deletions and unusual filenames retain exact paths and line counts", async context => {
  const root = await fixture(context)
  await repository(root)
  await writeFile(join(root, "deleted.txt"), "remove\n")
  const unusual = process.platform === "win32" ? "with spaces.txt" : "with\ttabs\nand lines.txt"
  await writeFile(join(root, unusual), "old\n")
  await git(root, "add", ".")
  await git(root, "commit", "--no-gpg-sign", "-m", "more files")
  await rename(join(root, "source.txt"), join(root, "renamed.txt"))
  await rm(join(root, "deleted.txt"))
  await writeFile(join(root, unusual), "new\n")
  await git(root, "add", "-A")
  await git(root, "config", "status.renames", "false")
  await git(root, "config", "diff.renames", "false")
  const snapshot = await inspection.status("1", [root])
  assert.deepEqual(snapshot.repositories[0]!.changes.find(file => file.path === "renamed.txt"), {
    path: "renamed.txt", previousPath: "source.txt", kind: "staged", status: "renamed", additions: 0, deletions: 0,
  })
  assert.equal(snapshot.repositories[0]!.changes.find(file => file.path === "deleted.txt")!.status, "deleted")
  assert.equal(snapshot.repositories[0]!.changes.find(file => file.path === unusual)!.additions, 1)
  assert.match((await inspection.diff(request(snapshot, "renamed.txt", "staged"), [root])).patch, /rename from source.txt\nrename to renamed.txt/u)
  assert.match((await inspection.diff(request(snapshot, unusual, "staged"), [root])).patch, /-old\n\+new/u)
})

test("conflicts stay visible and can be inspected", async context => {
  const root = await fixture(context)
  await repository(root)
  await git(root, "checkout", "-b", "other")
  await writeFile(join(root, "source.txt"), "other\n")
  await git(root, "commit", "-am", "other", "--no-gpg-sign")
  await git(root, "checkout", "main")
  await writeFile(join(root, "source.txt"), "main\n")
  await git(root, "commit", "-am", "main", "--no-gpg-sign")
  await assert.rejects(git(root, "merge", "other"))
  const snapshot = await inspection.status("1", [root])
  assert.deepEqual(snapshot.repositories[0]!.changes, [{ path: "source.txt", kind: "unstaged", status: "conflicted", additions: null, deletions: null }])
  const conflictDiff = await inspection.diff({ ...request(snapshot, "source.txt", "unstaged"), includeContext: true }, [root])
  assert.match(conflictDiff.patch, /^@@ /mu)
  assert.doesNotMatch(conflictDiff.patch, /^@@@ /mu)
  assert.match(conflictDiff.patch, /\+<<<<<<< HEAD/u)
  assert.equal(conflictDiff.oldContent, "main\n")
  assert.match(conflictDiff.newContent ?? "", /<<<<<<< HEAD/u)
})

test("diff requests reject unrelated repositories, traversal, pathspec magic and stale changes", async context => {
  const base = await fixture(context)
  const root = join(base, "owned")
  const other = join(base, "other")
  await repository(root)
  await repository(other)
  await writeFile(join(root, "source.txt"), "modified\n")
  const snapshot = await inspection.status("1", [root])
  const otherSnapshot = await inspection.status("2", [other])
  await assert.rejects(inspection.diff(request(otherSnapshot, "source.txt", "unstaged"), [root]), /does not belong/u)
  await assert.rejects(inspection.diff(request(snapshot, "../other/source.txt", "unstaged"), [root]), /Invalid Git file path/u)
  await assert.rejects(inspection.diff(request(snapshot, ":(glob)*", "unstaged"), [root]), /no longer present/u)
  if (process.platform !== "win32") {
    await writeFile(join(root, ":(glob)*"), "literal\n")
    assert.match((await inspection.diff(request(snapshot, ":(glob)*", "untracked"), [root])).patch, /\+literal/u)
  }
  await git(root, "checkout", "--", "source.txt")
  await assert.rejects(inspection.diff(request(snapshot, "source.txt", "unstaged"), [root]), /no longer present/u)
})

test("binary and oversized patches are explicit, and configured external diff commands are not run", async context => {
  const root = await fixture(context)
  await repository(root)
  await writeFile(join(root, "binary.bin"), Buffer.from([0, 1]))
  await git(root, "add", ".")
  await git(root, "commit", "--no-gpg-sign", "-m", "binary")
  await git(root, "config", "diff.external", "deskfleet-nonexistent-external-diff")
  await writeFile(join(root, "binary.bin"), Buffer.from([0, 2]))
  await writeFile(join(root, "source.txt"), "x".repeat(2 * 1024 * 1024))
  await writeFile(join(root, "new.txt"), "x".repeat(2 * 1024 * 1024))
  const snapshot = await inspection.status("1", [root])
  assert.equal(snapshot.repositories[0]!.error, undefined)
  const binary = await inspection.diff({ ...request(snapshot, "binary.bin", "unstaged"), includeContext: true }, [root])
  assert.equal(binary.binary, true)
  assert.equal(binary.oldContent, undefined)
  assert.equal(binary.newContent, undefined)
  for (const [path, kind] of [["source.txt", "unstaged"], ["new.txt", "untracked"]] as const) {
    const diff = await inspection.diff({ ...request(snapshot, path, kind), includeContext: true }, [root])
    assert.equal(diff.truncated, true)
    assert.equal(diff.contextTruncated, true)
    assert.equal(diff.oldContent, undefined)
    assert.equal(diff.newContent, undefined)
    assert.ok(Buffer.byteLength(diff.patch) <= 1024 * 1024)
  }
})

test("ignoreWhitespace hides whitespace-only changes while preserving content changes", async context => {
  const root = await fixture(context)
  await repository(root)
  await writeFile(join(root, "source.txt"), "first\n  second  \n")
  const snapshot = await inspection.status("1", [root])
  const normal = await inspection.diff(request(snapshot, "source.txt", "unstaged"), [root])
  assert.match(normal.patch, /\+  second  /u)
  const ignored = await inspection.diff({ ...request(snapshot, "source.txt", "unstaged"), ignoreWhitespace: true }, [root])
  assert.equal(ignored.ignoreWhitespace, true)
  assert.equal(ignored.patch, "")

  await writeFile(join(root, "source.txt"), "first\n  changed\n")
  const changed = await inspection.diff({ ...request(snapshot, "source.txt", "unstaged"), ignoreWhitespace: true }, [root])
  assert.match(changed.patch, /\+  changed/u)
})

test("includeContext returns before and after file text for index, worktree, branch, and untracked diffs", async context => {
  const root = await fixture(context)
  await repository(root)
  await writeFile(join(root, "source.txt"), "first\nindex\n")
  await git(root, "add", "source.txt")
  await writeFile(join(root, "source.txt"), "first\nworking\n")
  await writeFile(join(root, "new.txt"), "brand\nnew\n")
  const snapshot = await inspection.status("1", [root])

  const withoutContext = await inspection.diff({ ...request(snapshot, "source.txt", "staged"), includeContext: false }, [root])
  assert.equal(withoutContext.oldContent, undefined)
  assert.equal(withoutContext.newContent, undefined)

  const staged = await inspection.diff({ ...request(snapshot, "source.txt", "staged"), includeContext: true }, [root])
  assert.equal(staged.oldContent, "first\nsecond\n")
  assert.equal(staged.newContent, "first\nindex\n")
  assert.equal(staged.contextTruncated, undefined)

  const unstaged = await inspection.diff({ ...request(snapshot, "source.txt", "unstaged"), includeContext: true }, [root])
  assert.equal(unstaged.oldContent, "first\nindex\n")
  assert.equal(unstaged.newContent, "first\nworking\n")

  const untracked = await inspection.diff({ ...request(snapshot, "new.txt", "untracked"), includeContext: true }, [root])
  assert.equal(untracked.oldContent, "")
  assert.equal(untracked.newContent, "brand\nnew\n")

  const base = await inspection.status("1", [root], false, "base")
  const branch = await inspection.diff({ ...request(base, "source.txt", "branch", 0, "base"), includeContext: true }, [root])
  assert.equal(branch.oldContent, "first\nsecond\n")
  assert.equal(branch.newContent, "first\nworking\n")

  await rm(join(root, "source.txt"))
  const deletedSnapshot = await inspection.status("1", [root])
  const deleted = await inspection.diff({ ...request(deletedSnapshot, "source.txt", "unstaged"), includeContext: true }, [root])
  assert.equal(deleted.oldContent, "first\nindex\n")
  assert.equal(deleted.newContent, "")
})

test("includeContext follows renamed paths on the before side", async context => {
  const root = await fixture(context)
  await repository(root)
  await rename(join(root, "source.txt"), join(root, "renamed.txt"))
  await writeFile(join(root, "renamed.txt"), "first\nsecond\nrenamed\n")
  await git(root, "add", "-A")
  const snapshot = await inspection.status("1", [root])
  const renamed = await inspection.diff({ ...request(snapshot, "renamed.txt", "staged"), includeContext: true }, [root])
  assert.equal(renamed.oldContent, "first\nsecond\n")
  assert.equal(renamed.newContent, "first\nsecond\nrenamed\n")
})

test("untracked symlinks show the target name without exposing target contents", { skip: process.platform === "win32" }, async context => {
  const base = await fixture(context)
  const root = join(base, "source")
  await repository(root)
  await writeFile(join(base, "outside.txt"), "private target contents\n")
  await symlink("../outside.txt", join(root, "link.txt"))
  const snapshot = await inspection.status("1", [root])
  const diff = await inspection.diff(request(snapshot, "link.txt", "untracked"), [root])
  assert.match(diff.patch, /new file mode 120000/u)
  assert.match(diff.patch, /\+\.\.\/outside.txt/u)
  assert.equal(diff.patch.includes("private target contents"), false)
  assert.equal(await readFile(join(base, "outside.txt"), "utf8"), "private target contents\n")
})

test("branches lists local and remote branches without remote HEAD symrefs and orders currentBranch first", async context => {
  const base = await fixture(context)
  const root = join(base, "source")
  const plain = join(base, "plain")
  await repository(root)
  await mkdir(plain)
  await git(root, "branch", "feat/alpha")
  await git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
  await git(root, "update-ref", "refs/remotes/origin/feat/remote", "HEAD")
  await git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
  await git(root, "checkout", "feat/alpha")
  assert.deepEqual(await inspection.branches("1", root), {
    workspaceId: "1",
    currentBranch: "feat/alpha",
    branches: ["feat/alpha", "main", "origin/feat/remote", "origin/main"],
  })
  assert.deepEqual(await inspection.branches("1", plain), {
    workspaceId: "1",
    currentBranch: null,
    branches: [],
  })
})

test("home directory is refused as a Git repository while child repositories inside home remain usable", async context => {
  const home = await fixture(context)
  const downloads = join(home, "Downloads")
  const project = join(home, "Projects", "app")
  await repository(home)
  await mkdir(downloads, { recursive: true })
  await repository(project)
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = home
  process.env.USERPROFILE = home
  try {
    const snapshot = await inspection.status("1", [home, downloads, project])
    assert.equal(snapshot.repositories.length, 1)
    assert.equal(snapshot.repositories[0]!.root, await realpath(project))
    assert.equal(snapshot.directories[0]!.repositoryId, null)
    assert.match(snapshot.directories[0]!.error!, /Refusing to inspect the home or root directory/u)
    assert.equal(snapshot.directories[1]!.repositoryId, null)
    assert.match(snapshot.directories[1]!.error!, /Refusing to inspect the home or root directory/u)
    assert.equal(snapshot.directories[2]!.repositoryId, snapshot.repositories[0]!.id)
    assert.deepEqual(await inspection.branches("1", home), { workspaceId: "1", currentBranch: null, branches: [] })
    const errors: (string | undefined)[] = []
    const stop = await inspection.watch([home], error => errors.push(error))
    stop()
    assert.ok(errors.some(error => error?.includes("Refusing to inspect the home or root directory")))
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test("base mode diffs merge-base to working tree, handles renames and untracked, and resolves base priority with fallback", async context => {
  const base = await fixture(context)
  const root = join(base, "repo")
  await repository(root)
  const commit = async (dir: string, msg: string) => { await git(dir, "add", "-A"); await git(dir, "commit", "--no-gpg-sign", "-m", msg) }
  await writeFile(join(root, "rename-me.txt"), "keep\n")
  await commit(root, "second base")
  const mainTip = await git(root, "rev-parse", "HEAD")

  await git(root, "checkout", "-b", "release/1")
  await writeFile(join(root, "release.txt"), "release\n")
  await commit(root, "release")
  await git(root, "checkout", "-b", "feat/work")
  await writeFile(join(root, "source.txt"), "first\ncommitted\n")
  await rename(join(root, "rename-me.txt"), join(root, "renamed.txt"))
  await commit(root, "feature")

  // Advance main after branching; merge-base excludes main's unrelated commit.
  await git(root, "checkout", "main")
  await writeFile(join(root, "upstream-only.txt"), "other\n")
  await commit(root, "upstream")
  await git(root, "checkout", "feat/work")
  await writeFile(join(root, "source.txt"), "first\ncommitted\nworking-edit\n")
  await writeFile(join(root, "staged-new.txt"), "staged\n")
  await git(root, "add", "staged-new.txt")
  await writeFile(join(root, "untracked.txt"), "brand new\n")

  // Default resolves local main; ignores later main commit, merges committed+staged+unstaged+untracked.
  const snapshot = await inspection.status("1", [root], false, "base")
  const checkout = snapshot.repositories[0]!
  assert.equal(checkout.baseBranch, "main")
  assert.equal(checkout.changes.some(file => file.path === "upstream-only.txt"), false)
  assert.deepEqual(checkout.changes.find(file => file.path === "source.txt"), { path: "source.txt", kind: "branch", status: "modified", additions: 2, deletions: 1 })
  assert.deepEqual(checkout.changes.find(file => file.path === "renamed.txt"), { path: "renamed.txt", previousPath: "rename-me.txt", kind: "branch", status: "renamed", additions: 0, deletions: 0 })
  assert.deepEqual(checkout.changes.find(file => file.path === "staged-new.txt"), { path: "staged-new.txt", kind: "branch", status: "added", additions: 1, deletions: 0 })
  assert.deepEqual(checkout.changes.find(file => file.path === "untracked.txt"), { path: "untracked.txt", kind: "untracked", status: "untracked", additions: 1, deletions: 0 })
  assert.match((await inspection.diff(request(snapshot, "source.txt", "branch", 0, "base"), [root])).patch, /-second\n\+committed\n\+working-edit/u)
  assert.match((await inspection.diff(request(snapshot, "renamed.txt", "branch", 0, "base"), [root])).patch, /rename from rename-me.txt\nrename to renamed.txt/u)
  assert.match((await inspection.diff(request(snapshot, "untracked.txt", "untracked", 0, "base"), [root])).patch, /\+brand new/u)
  await assert.rejects(inspection.diff(request(snapshot, "upstream-only.txt", "branch", 0, "base"), [root]), /no longer present/u)
  await assert.rejects(inspection.diff(request(snapshot, "source.txt", "branch"), [root]), /Invalid Git diff kind/u)

  // Remote HEAD takes priority over local main, and explicit baseBranch overrides remote HEAD.
  await git(root, "remote", "add", "origin", "https://example.invalid/org/repo.git")
  await git(root, "update-ref", "refs/remotes/origin/main", mainTip)
  await git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
  assert.equal((await inspection.status("1", [root], false, "base")).repositories[0]!.baseBranch, "origin/main")
  const hinted = await inspection.status("1", [root], false, "base", "release/1")
  assert.equal(hinted.repositories[0]!.baseBranch, "release/1")
  assert.equal(hinted.repositories[0]!.changes.some(file => file.path === "release.txt"), false)
  assert.match((await inspection.diff(request(hinted, "source.txt", "branch", 0, "base"), [root], "release/1")).patch, /\+working-edit/u)

  // Uncommitted mode stays separate; unborn repo falls back to uncommitted with null baseBranch.
  const uncommitted = await inspection.status("1", [root], false, "uncommitted")
  assert.equal(uncommitted.repositories[0]!.baseBranch, undefined)
  assert.equal(uncommitted.repositories[0]!.changes.some(file => file.path === "renamed.txt"), false)
  const unborn = join(base, "unborn")
  await repository(unborn, false)
  await writeFile(join(unborn, "draft.txt"), "hello\n")
  const fallback = await inspection.status("1", [unborn], false, "base")
  assert.equal(fallback.repositories[0]!.baseBranch, null)
  assert.deepEqual(fallback.repositories[0]!.changes.map(file => [file.path, file.kind]), [["draft.txt", "untracked"]])
})

test("operation detection failures keep working-tree status and still fail closed for writes", async context => {
  const root = await fixture(context)
  await repository(root)
  await writeFile(join(root, "source.txt"), "edited\n")

  // Keep the inaccessible target outside the fixture so recursive cleanup can still delete the repo.
  const blocked = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-blocked-")))
  await mkdir(join(blocked, "target"), { recursive: true })
  await chmod(blocked, 0o000)
  context.after(async () => {
    await chmod(blocked, 0o700).catch(() => {})
    await rm(blocked, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await symlink(join(blocked, "target"), join(root, ".git", "MERGE_HEAD"))

  await assert.rejects(detectOperationState(root), (error: NodeJS.ErrnoException) => error.code === "EACCES")

  const checkout = (await inspection.status("1", [root], true)).repositories[0]!
  assert.equal(checkout.branch, "main")
  assert.equal(checkout.head, await git(root, "rev-parse", "HEAD"))
  assert.equal(checkout.operationState, null)
  assert.equal(checkout.changesIncomplete, false)
  assert.match(checkout.error ?? "", /active Git operation/u)
  assert.deepEqual(checkout.changes, [
    { path: "source.txt", status: "modified", kind: "unstaged", additions: 1, deletions: 2 },
  ])
})

test("reftable and SHA-256 repositories support status, diffs, and branch listing", async context => {
  const base = await fixture(context)
  for (const [name, initArgs] of [
    ["reftable", ["init", "--ref-format=reftable", "--initial-branch=main"]],
    ["sha256", ["init", "--object-format=sha256", "--initial-branch=main"]],
  ] as const) {
    const root = join(base, name)
    await mkdir(root, { recursive: true })
    await git(root, ...initArgs)
    await git(root, "config", "core.autocrlf", "false")
    await git(root, "config", "user.name", "deskfleet test")
    await git(root, "config", "user.email", "test@example.invalid")
    await writeFile(join(root, "source.txt"), "first\n")
    await git(root, "add", ".")
    await git(root, "commit", "--no-gpg-sign", "-m", "initial")
    await writeFile(join(root, "source.txt"), "first\nupdated\n")
    const snapshot = await inspection.status(name, [root])
    const checkout = snapshot.repositories[0]!
    assert.equal(checkout.error, undefined)
    assert.equal(checkout.branch, "main")
    assert.equal(checkout.head, await git(root, "rev-parse", "HEAD"))
    assert.deepEqual(checkout.changes, [{ path: "source.txt", kind: "unstaged", status: "modified", additions: 1, deletions: 0 }])
    assert.match((await inspection.diff(request(snapshot, "source.txt", "unstaged"), [root])).patch, /\+updated/u)
    assert.deepEqual(await inspection.branches("1", root), { workspaceId: "1", currentBranch: "main", branches: ["main"] })
  }
})
