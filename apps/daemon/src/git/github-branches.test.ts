import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import type { CatalogSnapshot } from "@deskfleet/protocol/catalog"
import { checkoutGithubBranches, GitHubBranches, githubRepository, loadSshHostResolver, parseSshConfig } from "./github-branches.ts"
import { GitHubBranchWatches } from "./github-branch-watches.ts"

const execute = promisify(execFile)
const git = async (root: string, ...args: string[]) => execute("git", ["-C", root, ...args], { encoding: "utf8" })
class TestWatch extends EventEmitter {
  closed = false
  close() { this.closed = true }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function fixture(context: TestContext, hooks?: ConstructorParameters<typeof GitHubBranches>[1]) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-github-branches-")))
  const root = join(directory, "repo")
  await mkdir(root)
  await git(root, "init", "--initial-branch=main")
  await git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "--allow-empty", "-m", "initial")
  let notifications = 0
  const observer = new GitHubBranches(() => { notifications++ }, hooks)
  context.after(async () => {
    observer.close()
    // On Windows, a closing watch or an in-flight reftable Git command can still hold the checkout open.
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const catalog: CatalogSnapshot = {
    machineId: "1", machineName: "test", teamId: "1", sessions: [], sessionIds: ["3"],
    workspaces: [{ id: "1", name: "test", worktrees: [{ id: "2", sessionId: "3", workspaceId: "1", directories: [{ path: root }] }] }],
  }
  const sessionBranches = (inactive?: Set<string>) => observer.snapshot(catalog, inactive).githubBranches
  const waitForChange = (before = notifications) => eventually(() => notifications > before)
  const initial = async () => {
    const before = notifications
    assert.deepEqual(observer.snapshot(catalog), { githubBranches: [], workspaceGithubRepositories: [] })
    await waitForChange(before)
    return observer.snapshot(catalog)
  }
  return { directory, root, observer, catalog, sessionBranches, initial, waitForChange, notifications: () => notifications }
}
async function eventually(read: () => boolean) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) { if (read()) return; await delay(20) }
  assert.fail("GitHub branch projection did not update")
}

test("GitHub remote parsing accepts HTTPS and SSH while dropping credentials", () => {
  for (const value of ["git@github.com:Owner/Repo.git", "ssh://git@github.com/Owner/Repo.git", "https://user:secret@github.com/Owner/Repo.git", "https://github.com/Owner/Repo/"]) {
    assert.equal(githubRepository(value), "owner/repo")
  }
  for (const value of ["https://github.com.evil.test/owner/repo", "https://example.com/owner/repo", "/local/repo", "https://github.com/owner/repo/extra", "https://github.com/owner/repo?token=secret"]) {
    assert.equal(githubRepository(value), undefined)
  }
})

test("GitHub remote parsing resolves SSH host aliases, ssh.github.com, and configured GHE hosts", () => {
  const resolveSshHost = parseSshConfig(`
    # Multi-account aliases
    Host github-work github.work
      HostName github.com
      User git

    Host github-443
      HostName = ssh.github.com
      Port 443

    Host ghe-work
      HostName "github.company.test"

    Host !blocked.github-alias *.github-alias
      HostName github.com

    Host gitlab-work
      HostName gitlab.com

    Match host other-alias
      HostName github.com
  `)

  assert.equal(githubRepository("git@github-work:Owner/Repo.git", { resolveSshHost }), "owner/repo")
  assert.equal(githubRepository("github.work:Owner/Repo.git", { resolveSshHost }), "owner/repo")
  assert.equal(githubRepository("ssh://git@github-work/Owner/Repo.git", { resolveSshHost }), "owner/repo")
  assert.equal(githubRepository("ssh://git@github-work:2222/Owner/Repo.git", { resolveSshHost }), "owner/repo")
  assert.equal(githubRepository("git@github-443:Owner/Repo.git", { resolveSshHost }), "owner/repo")
  assert.equal(githubRepository("ssh://git@ssh.github.com:443/Owner/Repo.git"), "owner/repo")
  assert.equal(githubRepository("git@team.github-alias:Owner/Repo.git", { resolveSshHost }), "owner/repo")

  // SSH aliases do not apply to HTTPS remotes or non-GitHub targets or negated/Match blocks.
  for (const value of [
    "https://github-work/Owner/Repo.git",
    "git@gitlab-work:Owner/Repo.git",
    "git@blocked.github-alias:Owner/Repo.git",
    "git@other-alias:Owner/Repo.git",
    "git@github.com.evil.test:Owner/Repo.git",
    "C:/Owner/Repo",
  ]) {
    assert.equal(githubRepository(value, { resolveSshHost }), undefined, value)
  }

  // GitHub Enterprise hosts work via HTTPS, direct SSH, and SSH aliases when configured.
  const gheOptions = { hosts: ["github.company.test"], resolveSshHost }
  for (const value of [
    "https://github.company.test/Corp/Service.git",
    "git@github.company.test:Corp/Service.git",
    "git@ghe-work:Corp/Service.git",
    "ssh://git@ghe-work/Corp/Service.git",
  ]) {
    assert.equal(githubRepository(value, gheOptions), "corp/service", value)
  }
  assert.equal(githubRepository("https://github.company.test/Corp/Service.git"), undefined)
})

test("SSH config Include files and GHE hosts work in GitHubBranches and checkoutGithubBranches", async context => {
  const sshDir = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-ssh-config-")))
  const includeDir = join(sshDir, "config.d")
  await mkdir(includeDir)
  await writeFile(join(includeDir, "work.conf"), "Host github-work\n  HostName github.com\nHost ghe-corp\n  HostName ghe.example.test\n")
  const sshConfigPath = join(sshDir, "config")
  await writeFile(sshConfigPath, "Include config.d/*.conf\n")
  context.after(() => rm(sshDir, { recursive: true, force: true }))

  const resolver = await loadSshHostResolver(sshConfigPath)
  assert.equal(resolver("github-work"), "github.com")
  assert.equal(resolver("ghe-corp"), "ghe.example.test")

  const f = await fixture(context, { sshConfigPath, githubHosts: ["ghe.example.test"] })
  await git(f.root, "remote", "add", "origin", "git@github-work:acme/aliased.git")
  await git(f.root, "remote", "add", "enterprise", "git@ghe-corp:corp/internal.git")
  const snapshot = await f.initial()
  assert.deepEqual(snapshot.githubBranches, [{
    sessionId: "3",
    repositories: [
      { repository: "acme/aliased", headRepository: "acme/aliased", branch: "main" },
      { repository: "corp/internal", headRepository: "acme/aliased", branch: "main" },
    ],
  }])
  const cleanupBranches = await checkoutGithubBranches([f.root], { sshConfigPath, githubHosts: ["ghe.example.test"] })
  assert.deepEqual(cleanupBranches, [
    { repository: "acme/aliased", headRepository: "acme/aliased", branch: "main" },
    { repository: "corp/internal", headRepository: "acme/aliased", branch: "main" },
  ])
})

test("workspace repositories follow remotes on all configured directories without a Session or branch", async context => {
  const f = await fixture(context)
  const second = join(f.directory, "other")
  await mkdir(second)
  await git(second, "init", "--initial-branch=main")
  await git(second, "remote", "add", "origin", "git@github.com:acme/other.git")
  await git(second, "remote", "add", "shared", "git@github.com:acme/first.git")
  await git(f.root, "remote", "add", "origin", "https://token:secret@github.com/acme/first.git")
  await git(f.root, "switch", "--detach")
  f.catalog.workspaces[0]!.worktrees = [{ id: "2", workspaceId: "1", directories: [{ path: f.root }, { path: second }] }]
  await eventually(() => f.observer.snapshot(f.catalog).workspaceGithubRepositories[0]?.repositories.length === 2)
  assert.deepEqual(f.observer.snapshot(f.catalog), {
    workspaceGithubRepositories: [{ workspaceId: "1", repositories: ["acme/first", "acme/other"] }],
    githubBranches: [],
  })
  await git(second, "remote", "remove", "origin")
  await eventually(() => f.observer.snapshot(f.catalog).workspaceGithubRepositories[0]?.repositories.length === 1)
})

test("a plain Workspace directory gains and loses its GitHub repository after git init", async context => {
  const f = await fixture(context)
  const directory = join(f.directory, "plain")
  await mkdir(directory)
  f.catalog.workspaces[0]!.worktrees = [{ id: "2", workspaceId: "1", directories: [{ path: directory }] }]
  const repositories = () => f.observer.snapshot(f.catalog).workspaceGithubRepositories
  assert.deepEqual(repositories(), [])
  await git(directory, "init", "--initial-branch=main")
  await git(directory, "remote", "add", "origin", "git@github.com:acme/new.git")
  await eventually(() => repositories()[0]?.repositories[0] === "acme/new")
  await rm(join(directory, ".git"), { recursive: true, force: true })
  await eventually(() => repositories().length === 0)
})

test("catalog snapshots reconcile missing watch events in the background", async context => {
  const attached = deferred()
  const f = await fixture(context, { watch: () => { attached.resolve(); return new TestWatch() } })
  const directory = join(f.directory, "plain")
  await mkdir(directory)
  f.catalog.workspaces[0]!.worktrees = [{ id: "2", workspaceId: "1", directories: [{ path: directory }] }]
  // Suppress the post-registration timer too, so only an explicit read can discover git init.
  context.mock.timers.enable({ apis: ["setTimeout"] })
  assert.deepEqual(f.observer.snapshot(f.catalog).workspaceGithubRepositories, [])
  await attached.promise
  context.mock.timers.reset()
  await git(directory, "init", "--initial-branch=main")
  await git(directory, "remote", "add", "origin", "git@github.com:acme/snap.git")
  assert.deepEqual(f.observer.snapshot(f.catalog).workspaceGithubRepositories, [])
  await f.waitForChange()
  assert.deepEqual(f.observer.snapshot(f.catalog).workspaceGithubRepositories, [
    { workspaceId: "1", repositories: ["acme/snap"] },
  ])
  await rm(join(directory, ".git"), { recursive: true, force: true })
  await eventually(() => f.observer.snapshot(f.catalog).workspaceGithubRepositories.length === 0)
})

test("catalog projection shares checkout metadata and follows branch and remote changes", async context => {
  const f = await fixture(context)
  await git(f.root, "remote", "add", "origin", "git@github.com:owner/repo.git")
  const nested = join(f.root, "nested")
  await mkdir(nested)
  f.catalog.sessions.push({ id: "4", sessionId: "5", directories: [{ path: nested }, { path: f.root }] })
  const initial = (await f.initial()).githubBranches
  assert.equal(initial.length, 2)
  for (const session of initial) assert.deepEqual(session.repositories, [{ repository: "owner/repo", headRepository: "owner/repo", branch: "main" }])
  const before = f.notifications()
  await git(f.root, "switch", "-c", "feature/pr-status")
  await eventually(() => {
    if (f.notifications() <= before) return false
    const sessions = f.sessionBranches()
    return sessions.length === 2 && sessions.every(session => session.repositories[0]?.branch === "feature/pr-status")
  })
  const beforeRemote = f.notifications()
  await git(f.root, "remote", "set-url", "origin", "https://token:secret@github.com/new/repo.git")
  await f.waitForChange(beforeRemote)
  assert.equal(f.sessionBranches()[0]?.repositories[0]?.repository, "new/repo")
  const edits = f.notifications()
  await writeFile(join(f.root, "working-file.txt"), "working changes do not affect branch identity\n")
  await delay(200)
  assert.equal(f.notifications(), edits)
  assert.ok(!JSON.stringify(f.sessionBranches()).includes("secret"))
})

test("fork candidates preserve the tracked head and explicitly configured push remote", async context => {
  const f = await fixture(context)
  await git(f.root, "remote", "add", "origin", "git@github.com:contributor/repo.git")
  await git(f.root, "remote", "add", "upstream", "https://github.com/project/repo.git")
  await git(f.root, "config", "branch.main.remote", "origin")
  await git(f.root, "config", "branch.main.merge", "refs/heads/remote-feature")
  await git(f.root, "config", "push.default", "upstream")
  assert.deepEqual((await f.initial()).githubBranches[0]?.repositories, [
    { repository: "contributor/repo", headRepository: "contributor/repo", branch: "remote-feature" },
    { repository: "project/repo", headRepository: "contributor/repo", branch: "remote-feature" },
  ])
  await git(f.root, "config", "branch.main.remote", "upstream")
  await git(f.root, "config", "branch.main.pushRemote", "origin")
  await eventually(() => {
    const branch = f.sessionBranches()[0]?.repositories[1]
    return branch?.branch === "main" && branch.headRepository === "contributor/repo"
  })
  await git(f.root, "remote", "set-url", "--push", "origin", "git@github.com:another/repo.git")
  await eventually(() => f.sessionBranches()[0]?.repositories[1]?.headRepository === "another/repo")
})

test("a tag with the same name does not change the branch locator", async context => {
  const f = await fixture(context)
  await git(f.root, "remote", "add", "origin", "git@github.com:owner/repo.git")
  await git(f.root, "switch", "-c", "feature")
  await git(f.root, "-c", "tag.gpgsign=false", "tag", "feature")
  assert.deepEqual((await f.initial()).githubBranches[0]?.repositories, [
    { repository: "owner/repo", headRepository: "owner/repo", branch: "feature" },
  ])
})

test("current and matching push modes retain the local branch name instead of its differently named upstream", async context => {
  const f = await fixture(context)
  await git(f.root, "remote", "add", "origin", "git@github.com:owner/repo.git")
  await git(f.root, "switch", "-c", "feature")
  await git(f.root, "config", "branch.feature.remote", "origin")
  await git(f.root, "config", "branch.feature.merge", "refs/heads/old-name")
  for (const mode of ["current", "matching"]) {
    await git(f.root, "config", "push.default", "upstream")
    await eventually(() => f.sessionBranches()[0]?.repositories[0]?.branch === "old-name")
    await git(f.root, "config", "push.default", mode)
    await eventually(() => f.sessionBranches()[0]?.repositories[0]?.branch === "feature")
  }
})

test("detached managed worktrees gain a locator only after creating a branch and inactive sessions release it", async context => {
  const f = await fixture(context)
  await git(f.root, "remote", "add", "origin", "git@github.com:owner/repo.git")
  const worktree = join(f.directory, "session")
  await git(f.root, "worktree", "add", "--detach", worktree, "HEAD")
  f.catalog.workspaces[0]!.worktrees[0]!.directories = [{ path: worktree }]
  assert.deepEqual(f.sessionBranches(), [])
  await git(worktree, "switch", "-c", "worktree-feature")
  await eventually(() => f.sessionBranches()[0]?.repositories[0]?.branch === "worktree-feature")
  await git(f.root, "remote", "set-url", "origin", "git@github.com:owner/renamed.git")
  await eventually(() => f.sessionBranches()[0]?.repositories[0]?.repository === "owner/renamed")
  assert.deepEqual(f.sessionBranches(new Set(["3"])), [])
  const released = f.notifications()
  await git(worktree, "switch", "--detach")
  await delay(200)
  assert.equal(f.notifications(), released)
})

test("reftable repositories project GitHub branches and remotes", async context => {
  const f = await fixture(context)
  const reftable = join(f.directory, "reftable")
  await mkdir(reftable)
  await git(reftable, "init", "--ref-format=reftable", "--initial-branch=main")
  await git(reftable, "remote", "add", "origin", "git@github.com:acme/reftable.git")
  await git(reftable, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "--allow-empty", "-m", "initial")
  f.catalog.workspaces[0]!.worktrees[0]!.directories = [{ path: reftable }]
  assert.deepEqual((await f.initial()).githubBranches, [
    { sessionId: "3", repositories: [{ repository: "acme/reftable", headRepository: "acme/reftable", branch: "main" }] },
  ])
})

test("one stalled mount cannot hold up the catalog or a healthy checkout, and stale results cannot revive a released path", async context => {
  const gate = deferred()
  const handles: TestWatch[] = []
  const slow = "slow-mount"
  let probes = 0
  const f = await fixture(context, {
    resolveRoot: async path => {
      if (path === slow) { probes++; await gate.promise }
      return path
    },
    watch: () => {
      const watcher = new TestWatch()
      handles.push(watcher)
      return watcher
    },
  })
  context.after(() => gate.resolve())
  await git(f.root, "remote", "add", "origin", "git@github.com:acme/healthy.git")
  f.catalog.workspaces[0]!.worktrees[0]!.directories.unshift({ path: slow })
  f.catalog.workspaces[0]!.worktrees.push({ id: "4", sessionId: "5", directories: [{ path: f.root }] })
  const initial = await f.initial()
  assert.deepEqual(initial.githubBranches.map(entry => entry.sessionId), ["3", "5"])
  assert.equal(probes, 1)
  const before = f.notifications()
  const active = f.observer.snapshot(f.catalog, new Set(["3"]), 10)
  assert.deepEqual(active.githubBranches, [initial.githubBranches[1]])
  // An older concurrent read can reuse surviving metadata, but cannot restore Session 3.
  assert.deepEqual(f.observer.snapshot(f.catalog, new Set(), 9), active)
  gate.resolve()
  await delay(200)
  assert.equal(probes, 1)
  assert.equal(handles.length, 2) // only the healthy checkout and its .git
  assert.equal(f.notifications(), before)
  f.observer.snapshot({ sessions: [], workspaces: [] })
  assert.ok(handles.every(handle => handle.closed))
})

test("probe concurrency is bounded and closing drops queued work including repeated reads", async () => {
  const gate = deferred()
  const started: string[] = []
  const observer = new GitHubBranches(() => assert.fail("unexpected change after close"), {
    resolveRoot: async path => { started.push(path); await gate.promise; return path },
  })
  const directories = Array.from({ length: 50 }, (_, index) => ({ path: String(index) }))
  const catalog = { workspaces: [], sessions: [{ id: "1", sessionId: "2", directories }] }
  for (let index = 0; index < 10; index++) observer.snapshot(catalog)
  assert.deepEqual(started, ["0", "1", "2", "3"])
  observer.close()
  gate.resolve()
  await delay(0)
  assert.equal(started.length, 4)
})

for (const failure of ["throw", "error"]) {
  test(`GitHub metadata watch retries back off after ${failure}, even while a refresh is pending`, context => {
    context.mock.timers.enable({ apis: ["setTimeout", "Date"] })
    const paths = new Set(["root"])
    let attempts = 0
    let active = new TestWatch()
    const watches = new GitHubBranchWatches("root", () => watches.update(paths), () => {
      attempts++
      if (failure === "throw") throw new Error("watch limit reached")
      active = new TestWatch()
      return active
    })
    watches.update(paths)
    for (const delay of [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      const before = attempts
      if (failure === "error") {
        active.emit("error", new Error("watch limit reached"))
        assert.ok(active.closed)
      }
      watches.update(paths)
      context.mock.timers.tick(delay - 1)
      assert.equal(attempts, before)
      context.mock.timers.tick(1)
      assert.equal(attempts, before + 1)
    }
    if (failure === "error") active.emit("error", new Error("watch limit reached"))
    const before = attempts
    watches.close()
    context.mock.timers.tick(60_000)
    assert.equal(attempts, before)
  })
}
