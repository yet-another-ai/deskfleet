import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import test, { type TestContext } from "node:test"
import { promisify } from "node:util"
import {
  cleanupWorktreeArtifacts,
  parsePorcelainStatusPaths,
  parseTrackedChangedPaths,
  trackedFilesLsFilesArgs,
} from "./artifact-cleanup.ts"
import { ManagedSessionWorktrees, type ManagedSessionCatalog } from "./session-worktrees.ts"

const exec = promisify(execFile)

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (/^GIT_/iu.test(name) || /^SSH_ASKPASS$/iu.test(name)) delete env[name]
  }
  return {
    ...env,
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "https:ssh:file",
  }
}

const git = async (cwd: string, ...args: string[]) =>
  (await exec("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv() })).stdout

const gitStatusPorcelain = (cwd: string) =>
  git(cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none")

const isPathIgnored = async (cwd: string, absolutePath: string) => {
  // Test double for production checkIgnoredPaths (in-process, no pathspec magic).
  // check-ignore does not honor GIT_LITERAL_PATHSPECS; keep paths filesystem-relative.
  const relativePath = relative(cwd, absolutePath).replaceAll("\\", "/")
  try {
    await exec("git", ["-C", cwd, "check-ignore", "-q", "--", relativePath], {
      encoding: "utf8",
      env: gitEnv(),
    })
    return true
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false
    throw error
  }
}

const hasTrackedFiles = async (cwd: string, artifactPath: string) => {
  const { args } = trackedFilesLsFilesArgs(artifactPath)
  const listed = await git(cwd, "-c", "core.quotepath=false", ...args)
  return listed.split("\0").some(entry => entry.length > 0)
}

const cleanupOptions = { gitStatusPorcelain, isPathIgnored, hasTrackedFiles }

async function createFixture(context: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "df-artifact-cleanup-")))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const source = join(dir, "source")
  await mkdir(join(source, "dist"), { recursive: true })
  await git(source, "init", "--initial-branch=main")
  await git(source, "config", "core.autocrlf", "false")
  await writeFile(join(source, "source.txt"), "original\n")
  await writeFile(join(source, ".gitignore"), ".env\nbuild/\ntarget/\nnode_modules/\n")
  await writeFile(join(source, "dist", "tracked.txt"), "committed\n")
  await git(source, "add", ".")
  await git(source, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", "initial")

  const revision = (await git(source, "rev-parse", "HEAD")).trim()
  const machine = join(dir, "daemon")
  const sessionDir = join(machine, "session-worktrees", "1")
  await mkdir(sessionDir, { recursive: true })
  const worktreePath = join(await realpath(sessionDir), "repo-0")
  await git(source, "worktree", "add", "--detach", worktreePath, revision)
  await writeFile(join(sessionDir, "manifest.json"), JSON.stringify({
    sessionId: "1",
    worktrees: [{ path: worktreePath, repository: await realpath(join(source, ".git")), revision }],
  }))

  let nextId = 1
  const catalog: ManagedSessionCatalog = {
    snapshot: async () => ({
      teamId: "1", machineId: "1", machineName: "test", sessions: [],
      workspaces: [{ id: "1", name: "ws", worktrees: [{ id: "1", workspaceId: "1", directories: [{ path: source }] }] }],
    }),
    createWorkspaceSession: async workspaceId => ({ id: String(++nextId), machineId: "1", workspaceId }),
    attachSessionWorktree: async (sessionId, directories) => ({ id: sessionId, workspaceId: "1", sessionId, directories }),
    deleteWorkspaceSession: async () => {},
  }
  return { dir, source, catalog, managed: new ManagedSessionWorktrees(catalog, machine), worktreePath }
}

test("parsePorcelainStatusPaths classifies tracked, untracked, ignored, and rename entries", () => {
  assert.deepEqual(
    parsePorcelainStatusPaths(" M src/app.ts\0R  dist/new.js\0dist/old.js\0?? notes/a.md\0!! target/\0"),
    {
      trackedChanges: ["src/app.ts", "dist/new.js", "dist/old.js"],
      untracked: ["notes/a.md"],
      ignored: ["target/"],
    },
  )
  assert.deepEqual(parseTrackedChangedPaths(""), [])
})

test("deletes only Git-ignored authorized paths and preserves untracked user files", async context => {
  const { managed, worktreePath } = await createFixture(context)
  await writeFile(join(worktreePath, "source.txt"), "local edit\n")
  await writeFile(join(worktreePath, "notes.txt"), "untracked\n")
  await mkdir(join(worktreePath, "notes"), { recursive: true })
  await writeFile(join(worktreePath, "notes", "important.md"), "keep me\n")
  await writeFile(join(worktreePath, ".env"), "SECRET=keep\n")
  await mkdir(join(worktreePath, "build"), { recursive: true })
  await writeFile(join(worktreePath, "build", "keep.bin"), "ignored\n")
  await mkdir(join(worktreePath, "target", "debug"), { recursive: true })
  await writeFile(join(worktreePath, "target", "debug", "app.bin"), "bin\n")
  await mkdir(join(worktreePath, "node_modules", "pkg"), { recursive: true })
  await writeFile(join(worktreePath, "node_modules", "pkg", "index.js"), "mod\n")

  const [result] = await managed.cleanupRemovableArtifacts(
    "1",
    ["target", "node_modules", "notes", "missing"],
    cleanupOptions,
  )
  assert.deepEqual(result, {
    removed: ["target", "node_modules"],
    skipped: [
      { path: "notes", reason: "not-ignored" },
      { path: "missing", reason: "missing" },
    ],
    failed: [],
  })
  await assert.rejects(access(join(worktreePath, "target")), { code: "ENOENT" })
  await assert.rejects(access(join(worktreePath, "node_modules")), { code: "ENOENT" })
  assert.equal(await readFile(join(worktreePath, "source.txt"), "utf8"), "local edit\n")
  assert.equal(await readFile(join(worktreePath, "notes.txt"), "utf8"), "untracked\n")
  assert.equal(await readFile(join(worktreePath, "notes", "important.md"), "utf8"), "keep me\n")
  assert.equal(await readFile(join(worktreePath, ".env"), "utf8"), "SECRET=keep\n")
  assert.equal(await readFile(join(worktreePath, "build", "keep.bin"), "utf8"), "ignored\n")
})

test("skips targets containing uncommitted tracked changes", async context => {
  const { worktreePath } = await createFixture(context)
  await writeFile(join(worktreePath, "dist", "tracked.txt"), "modified\n")
  await mkdir(join(worktreePath, "target"), { recursive: true })
  await writeFile(join(worktreePath, "target", "bin.out"), "ok\n")

  const result = await cleanupWorktreeArtifacts(worktreePath, ["dist", "target"], cleanupOptions)
  assert.deepEqual(result, { removed: ["target"], skipped: [{ path: "dist", reason: "tracked-changes" }], failed: [] })
  assert.equal(await readFile(join(worktreePath, "dist", "tracked.txt"), "utf8"), "modified\n")
})

test("skips non-ignored paths even when listed in removableArtifacts", async context => {
  const { worktreePath } = await createFixture(context)
  await mkdir(join(worktreePath, "notes"), { recursive: true })
  await writeFile(join(worktreePath, "notes", "important.md"), "user notes\n")

  const result = await cleanupWorktreeArtifacts(worktreePath, ["notes"], cleanupOptions)
  assert.deepEqual(result, { removed: [], skipped: [{ path: "notes", reason: "not-ignored" }], failed: [] })
  assert.equal(await readFile(join(worktreePath, "notes", "important.md"), "utf8"), "user notes\n")
})

test("failed git status does not delete artifacts", async context => {
  const { worktreePath } = await createFixture(context)
  await mkdir(join(worktreePath, "target"), { recursive: true })
  await writeFile(join(worktreePath, "target", "bin.out"), "keep\n")

  await assert.rejects(
    cleanupWorktreeArtifacts(worktreePath, ["target"], {
      gitStatusPorcelain: async () => {
        throw Object.assign(new Error("git status failed"), { code: 128 })
      },
      isPathIgnored: async () => true,
      hasTrackedFiles: async () => false,
    }),
    /git status failed/u,
  )
  assert.equal(await readFile(join(worktreePath, "target", "bin.out"), "utf8"), "keep\n")
})

test("skips paths that still contain tracked files even when ignore rules match", async context => {
  const { worktreePath } = await createFixture(context)
  // dist/tracked.txt is committed; --no-index ignore matching must not authorize deleting it.
  const result = await cleanupWorktreeArtifacts(worktreePath, ["dist"], cleanupOptions)
  assert.deepEqual(result, { removed: [], skipped: [{ path: "dist", reason: "not-ignored" }], failed: [] })
  assert.equal(await readFile(join(worktreePath, "dist", "tracked.txt"), "utf8"), "committed\n")
})

test("tracked-file probe treats maxBuffer overflow as tracked presence", async context => {
  const { worktreePath } = await createFixture(context)
  await mkdir(join(worktreePath, "target"), { recursive: true })
  await writeFile(join(worktreePath, "target", "bin.out"), "keep\n")

  const result = await cleanupWorktreeArtifacts(worktreePath, ["target"], {
    gitStatusPorcelain,
    isPathIgnored: async () => true,
    hasTrackedFiles: async () => {
      throw Object.assign(new Error("stdout maxBuffer exceeded"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        gitCommandOutput: true,
      })
    },
  })
  assert.deepEqual(result, { removed: [], skipped: [{ path: "target", reason: "not-ignored" }], failed: [] })
  assert.equal(await readFile(join(worktreePath, "target", "bin.out"), "utf8"), "keep\n")
})

test("tracked-file probe uses the realpath-relative artifact spelling", async context => {
  const { worktreePath } = await createFixture(context)
  await mkdir(join(worktreePath, "target"), { recursive: true })
  await writeFile(join(worktreePath, "target", "bin.out"), "keep\n")
  const seen: string[] = []

  await cleanupWorktreeArtifacts(worktreePath, ["target"], {
    gitStatusPorcelain,
    isPathIgnored: async () => true,
    hasTrackedFiles: async (_cwd, path) => {
      seen.push(path)
      return false
    },
  })
  assert.deepEqual(seen, ["target"])
})

test("tracked-file probe uses :(icase,literal) pathspecs on case-insensitive platforms", () => {
  assert.deepEqual(trackedFilesLsFilesArgs("dist", "linux"), {
    args: ["ls-files", "-z", "--", "dist"],
    literalPaths: true,
  })
  assert.deepEqual(trackedFilesLsFilesArgs("dist", "darwin"), {
    args: ["ls-files", "-z", "--", ":(icase,literal)dist"],
    literalPaths: false,
  })
  assert.deepEqual(trackedFilesLsFilesArgs("Build[Debug]", "win32"), {
    args: ["ls-files", "-z", "--", ":(icase,literal)Build[Debug]"],
    literalPaths: false,
  })
  // Paths containing ":" cannot use magic pathspecs safely; keep literal matching.
  assert.deepEqual(trackedFilesLsFilesArgs("C:dist", "win32"), {
    args: ["ls-files", "-z", "--", "C:dist"],
    literalPaths: true,
  })
})

test("blocks direct and intermediate symlink escapes outside the worktree", async context => {
  const { dir, worktreePath } = await createFixture(context)
  const outside = join(dir, "outside-secret")
  await mkdir(join(outside, "nested"), { recursive: true })
  await writeFile(join(outside, "nested", "keep.txt"), "keep\n")
  const type = process.platform === "win32" ? "junction" : "dir"
  await symlink(outside, join(worktreePath, "linked-target"), type)
  await symlink(outside, join(worktreePath, "linked-parent"), type)

  const result = await cleanupWorktreeArtifacts(worktreePath, ["linked-target", "linked-parent/nested"], cleanupOptions)
  assert.deepEqual(result, {
    removed: [],
    skipped: [{ path: "linked-target", reason: "symlink" }, { path: "linked-parent/nested", reason: "symlink" }],
    failed: [],
  })
  assert.equal(await readFile(join(outside, "nested", "keep.txt"), "utf8"), "keep\n")
})

test("directory Sessions are never touched", async context => {
  const { managed, catalog, source } = await createFixture(context)
  await mkdir(join(source, "target"), { recursive: true })
  await writeFile(join(source, "target", "keep.bin"), "keep\n")
  const dirSession = await catalog.createWorkspaceSession("1")
  await managed.useDirectories(dirSession)

  assert.deepEqual(await managed.cleanupRemovableArtifacts(dirSession.id, ["target"]), [])
  assert.equal(await readFile(join(source, "target", "keep.bin"), "utf8"), "keep\n")
})
