import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { promisify } from "node:util"
import { GitInspection } from "./inspection.ts"
import { parseDecorations, readCommitDetail, readCommitFileDiff, readGitLog } from "./log.ts"

const execute = promisify(execFile)
const git = async (root: string, ...args: string[]) => (await execute("git", ["-C", root, ...args], { encoding: "utf8" })).stdout.trimEnd()

async function fixture(context: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-log-")))
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  return root
}

async function initRepo(root: string): Promise<void> {
  await mkdir(root, { recursive: true })
  await git(root, "init", "--initial-branch=main")
  await git(root, "config", "core.autocrlf", "false")
  await git(root, "config", "user.name", "deskfleet test")
  await git(root, "config", "user.email", "test@example.invalid")
  await git(root, "config", "commit.gpgsign", "false")
}

test("parseDecorations classifies HEAD, local, remote, and tag refs", () => {
  assert.deepEqual(
    parseDecorations("HEAD -> refs/heads/main, tag: refs/tags/v1.0.0, refs/remotes/origin/main, refs/remotes/origin/HEAD, refs/heads/feature"),
    [
      { kind: "head", name: "HEAD" },
      { kind: "local", name: "main" },
      { kind: "tag", name: "v1.0.0" },
      { kind: "remote", name: "origin/main" },
      { kind: "local", name: "feature" },
    ],
  )
})

test("readGitLog returns empty list on unborn repo and paginates commit graph with merge parents", async context => {
  const root = await fixture(context)
  await initRepo(root)
  const inspection = new GitInspection()
  const repoId = (await inspection.status("1", [root], true)).repositories[0]!.id

  const empty = await readGitLog({ sessionId: "1", repositoryId: repoId }, [root])
  assert.equal(empty.head, null)
  assert.deepEqual(empty.commits, [])
  assert.equal(empty.hasMore, false)

  await writeFile(join(root, "a.txt"), "line one\nline two\nline three\nline four\n")
  await git(root, "add", ".")
  await git(root, "commit", "-m", "first commit")

  await git(root, "checkout", "-b", "feature")
  await writeFile(join(root, "b.txt"), "branch\n")
  await git(root, "add", ".")
  await git(root, "commit", "-m", "feature commit")

  await git(root, "checkout", "main")
  await writeFile(join(root, "c.txt"), "main\n")
  await git(root, "add", ".")
  await git(root, "commit", "-m", "main commit")

  await git(root, "merge", "--no-ff", "feature", "-m", "merge feature")
  await git(root, "tag", "v0.1.0")

  const page1 = await readGitLog({ sessionId: "1", repositoryId: repoId, limit: 2, skip: 0 }, [root])
  assert.equal(page1.commits.length, 2)
  assert.equal(page1.hasMore, true)
  assert.equal(page1.commits[0]!.subject, "merge feature")
  assert.equal(page1.commits[0]!.parents.length, 2)
  assert.ok(page1.commits[0]!.refs.some(r => r.kind === "head"))
  assert.ok(page1.commits[0]!.refs.some(r => r.kind === "local" && r.name === "main"))
  assert.ok(page1.commits[0]!.refs.some(r => r.kind === "tag" && r.name === "v0.1.0"))

  const page2 = await readGitLog({ sessionId: "1", repositoryId: repoId, limit: 2, skip: 2 }, [root])
  assert.equal(page2.commits.length, 2)
  assert.equal(page2.hasMore, false)

  const mergeOid = page1.commits[0]!.oid
  const mergeDetail = await readCommitDetail({ sessionId: "1", repositoryId: repoId, oid: mergeOid }, [root])
  assert.deepEqual(mergeDetail.files, [{ path: "b.txt", status: "added", additions: 1, deletions: 0 }])
  const mergeDiff = await readCommitFileDiff({ sessionId: "1", repositoryId: repoId, oid: mergeOid, path: "b.txt" }, [root])
  assert.match(mergeDiff.patch, /\+branch/u)

  const featureOid = page1.commits[0]!.parents[1]!
  const detail = await readCommitDetail({ sessionId: "1", repositoryId: repoId, oid: featureOid }, [root])
  assert.equal(detail.subject, "feature commit")
  assert.deepEqual(detail.files, [{ path: "b.txt", status: "added", additions: 1, deletions: 0 }])

  const diff = await readCommitFileDiff({ sessionId: "1", repositoryId: repoId, oid: featureOid, path: "b.txt" }, [root])
  assert.match(diff.patch, /\+branch/u)
  assert.equal(diff.binary, false)
  assert.equal(diff.truncated, false)

  // Renamed files in a commit include previousPath so diff-tree emits a rename diff.
  await git(root, "mv", "a.txt", "a-renamed.txt")
  await writeFile(join(root, "a-renamed.txt"), "line one\nline two\nline three\nline four\nrenamed\n")
  await git(root, "add", "-A")
  await git(root, "commit", "-m", "rename a.txt")
  const renamedOid = await git(root, "rev-parse", "HEAD")
  const renameDetail = await readCommitDetail({ sessionId: "1", repositoryId: repoId, oid: renamedOid }, [root])
  assert.equal(renameDetail.files[0]?.status, "renamed")
  assert.equal(renameDetail.files[0]?.previousPath, "a.txt")
  assert.equal(renameDetail.files[0]?.path, "a-renamed.txt")
  const renameDiff = await readCommitFileDiff({
    sessionId: "1",
    repositoryId: repoId,
    oid: renamedOid,
    path: "a-renamed.txt",
    previousPath: "a.txt",
  }, [root])
  assert.match(renameDiff.patch, /rename from a\.txt/u)
  assert.match(renameDiff.patch, /rename to a-renamed\.txt/u)
})
