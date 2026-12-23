import assert from "node:assert/strict"
import type { NonSharedBuffer } from "node:buffer"
import { execFile } from "node:child_process"
import fs, { type FSWatcher } from "node:fs"
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { syncBuiltinESMExports } from "node:module"
import { join, relative, sep } from "node:path"
import test, { type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { gitWatchState } from "@deskfleet/native"
import { checkIgnoredPaths } from "./client.ts"
import { GitInspection } from "./inspection.ts"
import type { GitWatchHooks } from "./watch.ts"

const execute = promisify(execFile)
const git = async (root: string, ...args: string[]) => (await execute("git", ["-C", root, ...args], { encoding: "utf8" })).stdout.trimEnd()

async function eventually(condition: () => boolean | Promise<boolean>, message: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (await condition()) return
    await delay(20)
  }
  assert.fail(message)
}

function controlledWatches(
  context: TestContext,
  recordedOptions?: Map<string, fs.WatchOptions>,
): Map<string, fs.WatchListener<string>> {
  const callbacks = new Map<string, fs.WatchListener<string>>()
  const optionsByPath = recordedOptions ?? new Map<string, fs.WatchOptions>()
  const original = fs.watch
  const underRecursiveWatch = (target: string) => {
    for (const [directory, watchOptions] of optionsByPath) {
      if (!watchOptions.recursive) continue
      if (target === directory || target.startsWith(`${directory}${sep}`)) return true
    }
    return false
  }
  const mock = context.mock.method(fs, "watch", (path: fs.PathLike, options: fs.WatchOptions, callback: fs.WatchListener<string>) => {
    const target = String(path)
    // Node on Linux expands recursive watches into per-directory non-recursive
    // fs.watch calls (including for directories created later). Record only the
    // attachments GitWatch requests so dual-mode assertions stay accurate.
    if (!options.recursive && underRecursiveWatch(target)) {
      // Node's recursive polyfill may deliver Buffer filenames; pass its listener through.
      return original(path, options, callback as fs.WatchListener<string | NonSharedBuffer>)
    }
    // FSEvents can deliver setup writes made before fs.watch was attached.
    // Supply only the event under test while retaining real watcher resources.
    // Publish coverage before calling through so Linux recursive expansion can
    // recognize parent watches; roll back if the OS attach fails (for example a
    // missing `.git/reftable` directory during the metadata walk).
    callbacks.set(target, callback)
    optionsByPath.set(target, options)
    let watcher: FSWatcher
    try {
      watcher = original(path, options, () => {})
    } catch (error) {
      if (callbacks.get(target) === callback) {
        callbacks.delete(target)
        optionsByPath.delete(target)
      }
      throw error
    }
    const close = watcher.close.bind(watcher)
    watcher.close = () => {
      if (callbacks.get(target) === callback) {
        callbacks.delete(target)
        optionsByPath.delete(target)
      }
      close()
    }
    return watcher
  })
  syncBuiltinESMExports()
  context.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  return callbacks
}

async function repository(root: string): Promise<void> {
  await mkdir(root, { recursive: true })
  await git(root, "init", "--initial-branch=main")
  await git(root, "config", "core.autocrlf", "false")
  await git(root, "config", "user.name", "deskfleet test")
  await git(root, "config", "user.email", "test@example.invalid")
  await writeFile(join(root, "source.txt"), "first\n")
  await git(root, "add", ".")
  await git(root, "commit", "--no-gpg-sign", "-m", "initial")
}

async function fixture(context: TestContext, initialize = true, hooks?: GitWatchHooks) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-watch-")))
  const inspection = new GitInspection(undefined, hooks)
  const releases: Array<() => void> = []
  context.after(async () => {
    for (const release of releases.splice(0)) release()
    inspection.close()
    // Windows keeps fs.watch handles briefly after close (especially submodule
    // trees). Retry the same way smoke scripts clear temp directories.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  if (initialize) await repository(root)
  let events = 0
  const errors: string[] = []
  const stop = await inspection.watch([root], error => { events++; if (error) errors.push(error) })
  releases.push(stop)
  async function changed(action: () => Promise<unknown>) {
    const before = events
    await action()
    const until = Date.now() + 5_000
    while (events === before && Date.now() < until) await delay(20)
    assert.ok(events > before, "OS notification did not arrive")
    assert.deepEqual(errors, [])
  }
  async function watch(paths: string[], listener: (error?: string) => void) {
    const release = await inspection.watch(paths, listener)
    releases.push(release)
    return release
  }
  return { root, inspection, stop, watch, changed, errors, events: () => events }
}

test("a blocked checkout does not delay another root, and only the last subscriber cancels its scan", async context => {
  const callbacks = controlledWatches(context)
  const directory = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-watch-start-")))
  const slow = join(directory, "slow"), fast = join(directory, "fast")
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  let scans = 0
  const inspection = new GitInspection(undefined, {
    recursive: false,
    watchState: async root => {
      if (root === slow) { scans++; await gate }
      return gitWatchState(root)
    },
  })
  context.after(async () => {
    resume()
    inspection.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await repository(slow)
  await repository(fast)
  const first = new AbortController(), second = new AbortController()
  const changes: (string | undefined)[] = []
  const one = inspection.watch([slow], () => {}, first.signal)
  await eventually(() => scans === 1, "first viewer never started the scan")
  const two = inspection.watch([slow, fast], error => changes.push(error), second.signal)
  await eventually(() => changes.length > 0, "second checkout waited for the slow scan")
  assert.deepEqual(changes, [undefined])
  assert.ok(callbacks.has(fast))
  // Wait for the shared subscription itself, independent of resolution order.
  await eventually(() => {
    callbacks.get(slow)!("change", ".git")
    return changes.length === 2
  }, "second viewer did not join the pending watch")
  first.abort()
  assert.ok(callbacks.has(slow), "the other viewer still owns the slow watch")
  second.abort()
  assert.equal(callbacks.size, 0)
  resume()
  await Promise.all([one, two])
  assert.equal(scans, 1)
  assert.equal(callbacks.size, 0)
  assert.deepEqual(changes, [undefined, undefined], "cancelled scans must not publish a late invalidation")
})

test("OS events refresh tracked edits, atomic saves, new directories, staging and deletion", async context => {
  const f = await fixture(context)
  const status = () => f.inspection.status("1", [f.root])
  assert.equal((await status()).repositories[0]!.changes.length, 0)
  await f.changed(() => writeFile(join(f.root, "source.txt"), "changed\n"))
  assert.equal((await status()).repositories[0]!.changes[0]!.kind, "unstaged")
  await f.changed(async () => {
    await writeFile(join(f.root, "temporary.txt"), "atomic replacement\n")
    await rename(join(f.root, "temporary.txt"), join(f.root, "source.txt"))
  })
  await f.changed(() => writeFile(join(f.root, "source.txt"), "after atomic save\n"))
  await f.changed(() => git(f.root, "add", "source.txt"))
  assert.equal((await status()).repositories[0]!.changes[0]!.kind, "staged")
  await f.changed(async () => {
    await mkdir(join(f.root, "nested", "deeper"), { recursive: true })
    await writeFile(join(f.root, "nested", "deeper", "new.txt"), "new\n")
  })
  await delay(350)
  await f.changed(() => writeFile(join(f.root, "nested", "deeper", "new.txt"), "later\n"))
  assert.ok((await status()).repositories[0]!.changes.some(change => change.path === "nested/deeper/new.txt"))
  await f.changed(() => rm(join(f.root, "source.txt")))
  assert.ok((await status()).repositories[0]!.changes.some(change => change.status === "deleted"))
})

for (const recursive of [false, true]) {
  test(`Git watches accept local LFS and tool configuration and refresh edits (recursive=${recursive})`, async context => {
    const callbacks = controlledWatches(context)
    const f = await fixture(context, true, { recursive })
    f.stop()
    await writeFile(join(f.root, ".git", "info", "attributes"), "source.txt filter=lfs\n")
    for (const [key, value] of [
      ["filter.lfs.clean", "git-lfs clean -- %f"],
      ["filter.lfs.smudge", "git-lfs smudge -- %f"],
      ["filter.lfs.process", "git-lfs filter-process"],
      ["filter.lfs.required", "true"],
      ["some-tool.custom-setting", "value"],
      ["core.fsmonitor", "true"],
      ["core.hooksPath", ".git/custom-hooks"],
    ] as const) await git(f.root, "config", key, value)

    let events = 0
    const errors: string[] = []
    await f.watch([f.root], error => { events++; if (error) errors.push(error) })
    assert.equal(events, 1, "the initial watch invalidates provisional reads")
    events = 0
    assert.deepEqual(errors, [])
    const notify = callbacks.get(f.root)
    assert.ok(notify, "repository with local configuration was not watched")
    const initial = (await f.inspection.status("1", [f.root])).repositories[0]!
    assert.equal(initial.error, undefined)
    assert.deepEqual(initial.changes, [])

    await writeFile(join(f.root, "source.txt"), "changed with local LFS configuration\n")
    notify("change", "source.txt")
    assert.equal(events, 1)
    const edited = (await f.inspection.status("1", [f.root])).repositories[0]!
    assert.equal(edited.error, undefined)
    assert.notEqual(edited, initial)
    assert.ok(edited.changes.some(change => change.path === "source.txt" && change.kind === "unstaged"))
    assert.deepEqual(errors, [])
  })

  test(`watched checkouts share cached and concurrent reads until invalidated, forced, or released (recursive=${recursive})`, async context => {
    const callbacks = controlledWatches(context)
    const f = await fixture(context, true, { recursive })
    const [first, second] = await Promise.all([f.inspection.status("1", [f.root]), f.inspection.status("2", [f.root])])
    assert.equal(first.repositories[0], second.repositories[0])
    assert.equal((await f.inspection.status("3", [f.root])).repositories[0], first.repositories[0])
    const forced = await f.inspection.status("1", [f.root], true)
    assert.notEqual(forced.repositories[0], first.repositories[0])
    let otherEvents = 0
    const beforeJoin = f.events()
    const stopOther = await f.watch([f.root], () => { otherEvents++ })
    assert.equal(otherEvents, 1, "a late subscriber catches up after discovery")
    assert.equal(f.events(), beforeJoin, "a new viewer must not invalidate the shared cache")
    assert.equal((await f.inspection.status("2", [f.root])).repositories[0], forced.repositories[0])
    otherEvents = 0
    f.stop()
    const before = f.events()
    const notifyRoot = callbacks.get(f.root)!
    await writeFile(join(f.root, "source.txt"), "still observed\n")
    notifyRoot("change", "source.txt")
    assert.equal(otherEvents, 1)
    assert.equal(f.events(), before)
    const invalidated = await f.inspection.status("1", [f.root])
    assert.notEqual(invalidated.repositories[0], forced.repositories[0])
    assert.equal(invalidated.repositories[0]!.changes[0]!.kind, "unstaged")
    stopOther()
    assert.equal(callbacks.size, 0)
    const stopped = otherEvents
    await writeFile(join(f.root, "source.txt"), "no observers\n")
    notifyRoot("change", "source.txt")
    assert.equal(otherEvents, stopped)
    const uncached = await f.inspection.status("1", [f.root])
    assert.notEqual((await f.inspection.status("1", [f.root])).repositories[0], uncached.repositories[0])
  })
}

test("non-recursive mode excludes ignored trees from directory subscriptions while watching tracked ignored parents", async context => {
  const callbacks = controlledWatches(context)
  let classified = 0
  const f = await fixture(context, true, {
    recursive: false,
    ignoredPaths: async (root, paths) => {
      const result = await checkIgnoredPaths(root, paths)
      classified++
      return result
    },
  })
  f.stop()
  await mkdir(join(f.root, "generated", "deep"), { recursive: true })
  await mkdir(join(f.root, "mixed"))
  await writeFile(join(f.root, "mixed", "tracked.txt"), "tracked\n")
  await git(f.root, "add", "mixed/tracked.txt")
  await writeFile(join(f.root, ".gitignore"), "generated/\nmixed/\n*.log\n")
  let events = 0
  const errors: string[] = []
  await f.watch([f.root], error => { events++; if (error) errors.push(error) })
  assert.equal(events, 1, "the initial watch invalidates provisional reads")
  events = 0
  const before = await f.inspection.status("1", [f.root])
  assert.equal(callbacks.has(join(f.root, "generated")), false)
  assert.equal(callbacks.has(join(f.root, "generated", "deep")), false)
  assert.equal(callbacks.has(join(f.root, ".git", "objects")), false)
  assert.equal(callbacks.has(join(f.root, ".git", "logs")), false)
  assert.ok(callbacks.has(join(f.root, "mixed")), "tracked files keep their ignored parent watched")
  await writeFile(join(f.root, "generated", "deep", "build.txt"), "ignored\n")
  await writeFile(join(f.root, "new.log"), "ignored new file\n")
  await writeFile(join(f.root, ".git", "objects", "info", "watcher-test"), "unrelated object metadata\n")
  await writeFile(join(f.root, ".git", "logs", "watcher-test"), "unrelated reflog\n")
  const previous = classified
  callbacks.get(f.root)!("change", "generated")
  callbacks.get(f.root)!("rename", "new.log")
  callbacks.get(f.root)!("change", ".git/objects/info/watcher-test")
  callbacks.get(join(f.root, ".git"))!("change", "objects/info/watcher-test")
  callbacks.get(join(f.root, ".git"))!("change", "logs/watcher-test")
  callbacks.get(join(f.root, ".git"))!("rename", "index.lock")
  await eventually(() => classified > previous, "new ignored file was not classified by Git")
  await new Promise<void>(resolve => setImmediate(resolve))
  callbacks.get(f.root)!("change", "new.log")
  assert.equal(events, 0)
  assert.equal((await f.inspection.status("1", [f.root])).repositories[0], before.repositories[0])
  await writeFile(join(f.root, "mixed", "tracked.txt"), "tracked change despite ignore\n")
  callbacks.get(join(f.root, "mixed"))!("change", "tracked.txt")
  assert.equal(events, 1)
  assert.notEqual((await f.inspection.status("1", [f.root])).repositories[0], before.repositories[0])
  assert.deepEqual(errors, [])
})

test("recursive mode uses a single root watch while filtering ignored paths, nested .gitignore files and metadata noise", async context => {
  const options = new Map<string, fs.WatchOptions>()
  const callbacks = controlledWatches(context, options)
  const externalDir = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-excludes-")))
  context.after(() => rm(externalDir, { recursive: true, force: true }))
  let classified = 0
  const f = await fixture(context, true, {
    recursive: true,
    ignoredPaths: async (root, paths) => {
      const result = await checkIgnoredPaths(root, paths)
      classified++
      return result
    },
  })
  f.stop()
  await mkdir(join(f.root, "generated", "deep"), { recursive: true })
  await mkdir(join(f.root, "mixed"))
  await writeFile(join(f.root, "mixed", "tracked.txt"), "tracked\n")
  await git(f.root, "add", "mixed/tracked.txt")
  await writeFile(join(f.root, ".gitignore"), "generated/\nmixed/\n*.log\n")
  let events = 0
  const errors: string[] = []
  await f.watch([f.root], error => { events++; if (error) errors.push(error) })
  assert.equal(events, 1, "the initial watch invalidates provisional reads")
  events = 0
  assert.deepEqual([...callbacks.keys()], [f.root])
  assert.equal(options.get(f.root)?.recursive, true)
  const before = await f.inspection.status("1", [f.root])

  await writeFile(join(f.root, "generated", "deep", "build.txt"), "ignored\n")
  await writeFile(join(f.root, "generated", "deep", ".gitignore"), "*\n")
  await writeFile(join(f.root, "new.log"), "ignored new file\n")
  await writeFile(join(f.root, ".git", "objects", "info", "watcher-test"), "unrelated object metadata\n")
  await writeFile(join(f.root, ".git", "logs", "watcher-test"), "unrelated reflog\n")
  const previous = classified
  const notifyRoot = () => callbacks.get(f.root)!
  notifyRoot()("rename", join("generated", "deep", "build.txt"))
  notifyRoot()("rename", join("generated", "deep", ".gitignore"))
  notifyRoot()("rename", "new.log")
  notifyRoot()("change", join(".git", "objects", "info", "watcher-test"))
  notifyRoot()("change", join(".git", "logs", "watcher-test"))
  notifyRoot()("rename", join(".git", "index.lock"))
  await eventually(() => classified > previous, "new ignored paths were not classified by Git")
  await new Promise<void>(resolve => setImmediate(resolve))
  const settledClassifications = classified
  notifyRoot()("change", "new.log")
  notifyRoot()("change", join("generated", "deep", "build.txt"))
  notifyRoot()("change", join("generated", "deep", ".gitignore"))
  await delay(50)
  assert.equal(classified, settledClassifications)
  assert.equal(events, 0)
  assert.equal((await f.inspection.status("1", [f.root])).repositories[0], before.repositories[0])

  // Tracked file inside an ignored directory still invalidates through the single root watch.
  await writeFile(join(f.root, "mixed", "tracked.txt"), "tracked change despite ignore\n")
  notifyRoot()("change", join("mixed", "tracked.txt"))
  assert.equal(events, 1)
  assert.notEqual((await f.inspection.status("1", [f.root])).repositories[0], before.repositories[0])

  // `.git/info/exclude` edits invalidate and clear cached ignore classifications.
  await writeFile(join(f.root, "excluded.tmp"), "initially excluded\n")
  await writeFile(join(f.root, ".git", "info", "exclude"), "*.tmp\n")
  notifyRoot()("change", join(".git", "info", "exclude"))
  await delay(100)
  const afterExcludeSetup = events
  notifyRoot()("rename", "excluded.tmp")
  await delay(80)
  assert.equal(events, afterExcludeSetup)
  await writeFile(join(f.root, ".git", "info", "exclude"), "")
  notifyRoot()("change", join(".git", "info", "exclude"))
  await eventually(
    async () => (await f.inspection.status("1", [f.root])).repositories[0]!.changes.some(change => change.path === "excluded.tmp"),
    ".git/info/exclude edit did not expose previously excluded file",
  )

  // In-tree `core.excludesFile` reuses the root recursive watch; out-of-tree adds one non-recursive parent watch.
  const inTreeExcludes = join(f.root, ".custom-excludes")
  await writeFile(inTreeExcludes, "*.intree\n")
  await git(f.root, "config", "core.excludesFile", inTreeExcludes)
  notifyRoot()("change", join(".git", "config"))
  await delay(100)
  assert.deepEqual([...callbacks.keys()], [f.root])

  const externalExcludes = join(externalDir, "global-excludes")
  await writeFile(externalExcludes, "*.ext\n")
  await writeFile(join(f.root, "external.ext"), "ignored via external excludes\n")
  await git(f.root, "config", "core.excludesFile", externalExcludes)
  notifyRoot()("change", join(".git", "config"))
  await eventually(() => callbacks.has(externalDir), "out-of-tree core.excludesFile parent was not watched")
  assert.deepEqual(new Set(callbacks.keys()), new Set([f.root, externalDir]))
  assert.equal(options.get(externalDir)?.recursive, undefined)
  const beforeSibling = events
  await writeFile(join(externalDir, "unrelated.txt"), "sibling\n")
  callbacks.get(externalDir)!("change", "unrelated.txt")
  assert.equal(events, beforeSibling)
  await writeFile(externalExcludes, "")
  callbacks.get(externalDir)!("change", "global-excludes")
  await eventually(
    async () => (await f.inspection.status("1", [f.root])).repositories[0]!.changes.some(change => change.path === "external.ext"),
    "out-of-tree core.excludesFile edit did not refresh cached status",
  )
  assert.deepEqual(errors, [])
})

test("OS events refresh tracked ignored paths and directories exposed by changed ignore rules", async context => {
  const f = await fixture(context)
  f.stop()
  await mkdir(join(f.root, "generated", "deep"), { recursive: true })
  await mkdir(join(f.root, "mixed"))
  await writeFile(join(f.root, "mixed", "tracked.txt"), "tracked\n")
  await git(f.root, "add", "mixed/tracked.txt")
  await writeFile(join(f.root, ".gitignore"), "generated/\nmixed/\n*.log\n")
  await writeFile(join(f.root, "generated", "deep", "build.txt"), "ignored\n")
  const errors: string[] = []
  await f.watch([f.root], error => { if (error) errors.push(error) })
  const changes = async () => (await f.inspection.status("1", [f.root])).repositories[0]!.changes
  assert.equal((await changes()).some(change => change.path === "generated/deep/build.txt"), false)
  await writeFile(join(f.root, "mixed", "tracked.txt"), "tracked change despite ignore\n")
  await eventually(async () => (await changes()).some(change => change.path === "mixed/tracked.txt" && change.kind === "unstaged"), "tracked ignored file did not invalidate its snapshot")
  await writeFile(join(f.root, ".gitignore"), "*.log\n")
  await eventually(async () => (await changes()).some(change => change.path === "generated/deep/build.txt" && change.additions === 1), "changed ignore rules did not expose the directory")
  await writeFile(join(f.root, "generated", "deep", "build.txt"), "now visible\nand watched\n")
  await eventually(async () => (await changes()).some(change => change.path === "generated/deep/build.txt" && change.additions === 2), "newly exposed directory did not refresh its cached contents")
  assert.deepEqual(errors, [])
})

for (const recursive of [false, true]) {
  test(`linked worktrees observe their separate index and HEAD plus common refs (recursive=${recursive})`, async context => {
    const options = new Map<string, fs.WatchOptions>()
    const callbacks = controlledWatches(context, options)
    const f = await fixture(context, true, { recursive })
    f.stop()
    const worktree = join(f.root, "linked")
    await git(f.root, "worktree", "add", "--detach", worktree, "HEAD")
    let events = 0
    const errors: string[] = []
    await f.watch([worktree], error => { events++; if (error) errors.push(error) })
    const [gitDir, commonDir] = await Promise.all(
      (await git(worktree, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir")).split("\n").map(path => realpath(path!)),
    )
    const resolvedWorktree = await realpath(worktree)
    if (recursive) {
      assert.deepEqual(new Set(callbacks.keys()), new Set([resolvedWorktree, commonDir!]))
      assert.equal(options.get(resolvedWorktree)?.recursive, true)
      assert.equal(options.get(commonDir!)?.recursive, true)
    }
    const notify = (directory: string, event: "change" | "rename", filename: string) => {
      const callback = callbacks.get(directory)
      assert.ok(callback, `missing watch for ${directory}`)
      callback(event, filename)
    }
    const status = async () => (await f.inspection.status("2", [worktree])).repositories[0]!
    const initial = await status()
    assert.equal(initial.branch, null)

    if (recursive) {
      const beforeOtherWorktree = events
      notify(commonDir!, "change", join("worktrees", "other-session", "index"))
      assert.equal(events, beforeOtherWorktree)
    }

    await git(worktree, "switch", "-c", "watched")
    if (recursive) notify(commonDir!, "change", relative(commonDir!, join(gitDir!, "HEAD")))
    else notify(gitDir!, "change", "HEAD")
    await eventually(async () => (await status()).branch === "watched", "worktree HEAD change did not invalidate its detached snapshot")

    await writeFile(join(worktree, "source.txt"), "linked\n")
    notify(resolvedWorktree, "change", "source.txt")
    await eventually(async () => (await status()).changes.some(change => change.path === "source.txt" && change.kind === "unstaged"), "worktree edit did not invalidate its clean snapshot")

    await git(worktree, "add", "source.txt")
    if (recursive) notify(commonDir!, "change", relative(commonDir!, join(gitDir!, "index")))
    else notify(gitDir!, "change", "index")
    await eventually(async () => (await status()).changes.some(change => change.path === "source.txt" && change.kind === "staged"), "separate worktree index did not invalidate its unstaged snapshot")
    // Let the index rebuild settle so the ref assertion below cannot pass from the index timer.
    await delay(100)
    await status()

    const next = await git(f.root, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "advance common ref")
    await git(f.root, "update-ref", "refs/heads/watched", next)
    if (recursive) notify(commonDir!, "change", join("refs", "heads", "watched"))
    else notify(join(commonDir!, "refs", "heads"), "change", "watched")
    await eventually(async () => (await status()).head === next, "common ref change did not invalidate the worktree HEAD snapshot")
    assert.deepEqual(errors, [])
  })
}

for (const recursive of [false, true]) {
  test(`a plain directory watches only its root non-recursively until it becomes a repository (recursive=${recursive})`, async context => {
    const options = new Map<string, fs.WatchOptions>()
    const callbacks = controlledWatches(context, options)
    const f = await fixture(context, false, { recursive })
    f.stop()
    const nested = join(f.root, "nested", "deeper")
    await mkdir(nested, { recursive: true })
    callbacks.clear()
    options.clear()
    let events = 0
    const errors: string[] = []
    await f.watch([f.root], error => { events++; if (error) errors.push(error) })
    assert.equal(events, 1, "the initial watch invalidates provisional reads")
    events = 0
    assert.deepEqual([...callbacks.keys()], [f.root])
    assert.equal(Boolean(options.get(f.root)?.recursive), false)
    assert.equal((await f.inspection.status("1", [f.root])).repositories.length, 0)
    await mkdir(join(f.root, "another"))
    callbacks.get(f.root)!("rename", "another")
    await writeFile(join(f.root, "unrelated.txt"), "plain file\n")
    callbacks.get(f.root)!("change", "unrelated.txt")
    assert.equal(events, 0)
    assert.deepEqual([...callbacks.keys()], [f.root])
    assert.equal(Boolean(options.get(f.root)?.recursive), false)

    // Simulate git init creating .git/ before writing HEAD past the scan debounce.
    const gitDir = join(f.root, ".git")
    await mkdir(gitDir)
    callbacks.get(f.root)!("rename", ".git")
    await eventually(() => callbacks.has(gitDir), "incomplete .git directory was not watched")
    assert.equal(Boolean(options.get(gitDir)?.recursive), false)

    await repository(f.root)
    callbacks.get(gitDir)!("change", "HEAD")
    if (recursive) {
      await eventually(
        () => events > 0 && options.get(f.root)?.recursive === true && !callbacks.has(gitDir),
        "initialized repository did not upgrade to a single recursive root watch",
      )
      assert.deepEqual([...callbacks.keys()], [f.root])
    } else {
      await eventually(() => events > 0 && callbacks.has(nested), "initialized repository did not watch its existing subdirectories")
    }
    assert.equal((await f.inspection.status("1", [f.root])).repositories.length, 1)
    const before = events
    await writeFile(join(nested, "deep.txt"), "initialized\n")
    if (recursive) callbacks.get(f.root)!("rename", join("nested", "deeper", "deep.txt"))
    else callbacks.get(nested)!("rename", "deep.txt")
    await eventually(() => events > before, "initialized repository did not observe nested file creation")
    assert.equal((await f.inspection.status("1", [f.root])).repositories[0]!.changes.length, 1)

    if (recursive) {
      await rm(gitDir, { recursive: true, force: true })
      callbacks.get(f.root)!("rename", ".git")
      await eventually(() => !options.get(f.root)?.recursive, "removed .git did not downgrade root watch back to non-recursive")
      assert.deepEqual([...callbacks.keys()], [f.root])
    }
    assert.deepEqual(errors, [])
  })
}

test("replacing a watched directory rebinds its watch and refreshes cached edits", async context => {
  const callbacks = controlledWatches(context)
  const f = await fixture(context, true, { recursive: false })
  const nested = join(f.root, "nested")
  await mkdir(nested)
  callbacks.get(f.root)!("rename", "nested")
  await eventually(() => callbacks.has(nested), "new directory was not watched")
  const original = callbacks.get(nested)!
  await rename(nested, join(f.root, "old"))
  await mkdir(nested)
  await writeFile(join(nested, "new.txt"), "replacement\n")
  callbacks.get(f.root)!("rename", "nested")
  await eventually(() => callbacks.has(nested) && callbacks.get(nested) !== original, "replacement directory did not receive a new watch")
  const status = async () => (await f.inspection.status("1", [f.root])).repositories[0]!
  assert.equal((await status()).changes.find(change => change.path === "nested/new.txt")?.additions, 1)
  await writeFile(join(nested, "new.txt"), "after replacement\nsecond line\n")
  callbacks.get(nested)!("change", "new.txt")
  await eventually(async () => (await status()).changes.find(change => change.path === "nested/new.txt")?.additions === 2, "replacement directory edit did not invalidate its cached snapshot")
  assert.deepEqual(f.errors, [])
})

test("transient .git/config permission errors are retried without a sticky failure", async context => {
  let watchCalls = 0
  const lock = "unable to access '.git/config': Permission denied"
  const f = await fixture(context, true, {
    watchState: async root => {
      if (watchCalls++ === 0) throw new Error(lock)
      return gitWatchState(root)
    },
  })
  assert.ok(watchCalls > 1, "watchState should retry after the injected lock")
  assert.deepEqual(f.errors, [])
  assert.equal((await f.inspection.status("1", [f.root])).repositories.length, 1)
  await f.changed(() => writeFile(join(f.root, "source.txt"), "after transient lock\n"))
})

test("a classify config-lock retry still rebinds a replaced directory watch", async context => {
  const callbacks = controlledWatches(context)
  const lock = "unable to access '.git/config': Permission denied"
  let failNextIgnore = false
  let ignoreCalls = 0
  const f = await fixture(context, true, {
    recursive: false,
    ignoredPaths: async (root, paths) => {
      if (failNextIgnore) {
        ignoreCalls++
        if (ignoreCalls === 1) throw new Error(lock)
      }
      return checkIgnoredPaths(root, paths)
    },
  })
  const nested = join(f.root, "nested")
  await mkdir(nested)
  callbacks.get(f.root)!("rename", "nested")
  await eventually(() => callbacks.has(nested), "new directory was not watched")
  const originalWatch = callbacks.get(nested)!
  failNextIgnore = true
  await rename(nested, join(f.root, "old"))
  await mkdir(nested)
  await writeFile(join(nested, "new.txt"), "replacement\n")
  callbacks.get(f.root)!("rename", "nested")
  await eventually(() => callbacks.has(nested) && callbacks.get(nested) !== originalWatch, "config-lock retry did not rebind the replaced directory watch")
  assert.ok(ignoreCalls > 1, "ignoredPaths should retry after the injected lock")
  assert.deepEqual(f.errors, [])
})

test("a successful classify config-lock retry restores the full rebuild retry budget", async context => {
  // Untracked file renames set the topology flag, but `#topology` returns for
  // files without scheduling a `#scan`. The classify success path must clear
  // `#configLockStreak` itself; otherwise a leftover streak of 1 makes the
  // CONFIG_LOCK_RETRIES-th rebuild lock raise `#failure`.
  const callbacks = controlledWatches(context)
  const lock = "unable to access '.git/config': Permission denied"
  const rebuildLocks = 40
  let injectClassifyLock = false
  let classifyCalls = 0
  let injectRebuildLocks = false
  let rebuildCalls = 0
  const f = await fixture(context, true, {
    watchState: async root => {
      if (injectRebuildLocks && rebuildCalls++ < rebuildLocks) throw new Error(lock)
      return gitWatchState(root)
    },
    ignoredPaths: async (root, paths) => {
      if (injectClassifyLock && classifyCalls++ === 0) throw new Error(lock)
      return checkIgnoredPaths(root, paths)
    },
  })
  injectClassifyLock = true
  await writeFile(join(f.root, "scratch.txt"), "untracked\n")
  callbacks.get(f.root)!("rename", "scratch.txt")
  await eventually(() => classifyCalls > 1, "classify did not retry after the injected lock")
  injectRebuildLocks = true
  await writeFile(join(f.root, ".gitignore"), "scratch.txt\n")
  callbacks.get(f.root)!("change", ".gitignore")
  // Backoff for 40 rebuild locks is capped at 500ms each (~20s); allow headroom.
  const deadline = Date.now() + 30_000
  while (rebuildCalls <= rebuildLocks && Date.now() < deadline) await delay(50)
  assert.ok(rebuildCalls > rebuildLocks, "rebuild did not consume the full config-lock retry budget")
  assert.deepEqual(f.errors, [])
})

for (const recursive of [false, true]) {
  test(`submodules use their own ignore rules and watch metadata outside the working tree (recursive=${recursive})`, async context => {
    const callbacks = controlledWatches(context)
    const f = await fixture(context, true, { recursive })
    // Finish submodule topology before watching. On Windows, `git submodule add`
    // briefly locks `.git/config`; racing an open watcher yields Permission denied
    // that is not a product failure once the lock is released.
    f.stop()
    const source = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-submodule-src-")))
    context.after(() => rm(source, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
    await repository(source)
    await writeFile(join(source, ".gitignore"), "generated/\n")
    await git(source, "add", ".gitignore")
    await git(source, "commit", "--no-gpg-sign", "-m", "ignore generated files")
    await git(f.root, "-c", "protocol.file.allow=always", "submodule", "add", source, "module")
    await git(f.root, "commit", "--no-gpg-sign", "-am", "submodule")
    const module = join(f.root, "module")
    await mkdir(join(module, "generated"))
    let events = 0
    const errors: string[] = []
    await f.watch([f.root], error => { events++; if (error) errors.push(error) })
    assert.equal(events, 1, "the initial watch invalidates provisional reads")
    events = 0
    const gitDir = await realpath(await git(module, "rev-parse", "--absolute-git-dir"))
    if (recursive) {
      assert.deepEqual(new Set(callbacks.keys()), new Set([f.root, module, gitDir]))
    }
    const notify = (directory: string, event: "change" | "rename", filename: string) => {
      const callback = callbacks.get(directory)
      assert.ok(callback, `missing watch for ${directory}`)
      callback(event, filename)
    }
    const status = async () => (await f.inspection.status("1", [f.root])).repositories[0]!
    const initial = await status()
    assert.equal(initial.changes.some(change => change.path === "module"), false)
    assert.equal(callbacks.has(join(module, "generated")), false)
    await writeFile(join(module, "generated", "build.txt"), "ignored\n")
    if (recursive) {
      // Both the enclosing recursive root watch and the submodule watch receive the OS event.
      notify(f.root, "rename", join("module", "generated", "build.txt"))
      notify(module, "rename", join("generated", "build.txt"))
      await delay(50)
    } else {
      notify(module, "change", "generated")
    }
    assert.equal(events, 0)
    assert.equal(await status(), initial)
    await writeFile(join(module, "source.txt"), "module change\n")
    notify(module, "change", "source.txt")
    const edited = await status()
    assert.equal(events, 1)
    assert.notEqual(edited, initial)
    assert.ok(edited.changes.some(change => change.path === "module"))
    await git(module, "add", "source.txt")
    notify(gitDir, "change", "index")
    assert.equal(events, 2)
    assert.notEqual(await status(), edited)
    assert.deepEqual(errors, [])
  })
}

for (const recursive of [false, true]) {
  test(`watcher failures stay visible through surviving events and another viewer can retry the shared watcher (recursive=${recursive})`, async context => {
    const watchers = new Map<string, FSWatcher>()
    const original = fs.watch
    const mock = context.mock.method(fs, "watch", (...args: Parameters<typeof fs.watch>) => {
      const watcher = original(...args)
      watchers.set(String(args[0]), watcher)
      return watcher
    })
    syncBuiltinESMExports()
    context.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
    const f = await fixture(context, true, { recursive })
    f.stop()
    await mkdir(join(f.root, "nested"))
    await writeFile(join(f.root, "nested", "tracked.txt"), "tracked\n")
    await git(f.root, "add", ".")
    const other = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-other-")))
    context.after(() => rm(other, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
    await repository(other)
    const first: (string | undefined)[] = []
    const second: (string | undefined)[] = []
    const stop = await f.watch([f.root, other], error => { first.push(error) })
    await f.watch([f.root, other], error => { second.push(error) })
    second.length = 0
    const failed = watchers.get(f.root)!
    failed.emit("error", new Error("injected lost subtree"))
    if (!recursive) {
      await writeFile(join(f.root, "nested", "tracked.txt"), "surviving watcher\n")
      await eventually(() => second.length > 1, "surviving subdirectory watcher did not fire")
      assert.match(second.at(-1)!, /injected lost subtree/u)
    }
    const beforeOther = second.length
    await writeFile(join(other, "source.txt"), "healthy checkout must preserve the other error\n")
    await eventually(() => second.length > beforeOther, "healthy checkout did not fire")
    assert.match(second.at(-1)!, /injected lost subtree/u)
    stop()
    await f.watch([f.root, other], error => { first.push(error) })
    assert.notEqual(watchers.get(f.root), failed)
    assert.equal(second.at(-1), undefined)
    const before = second.length
    await writeFile(join(f.root, "source.txt"), "recovered root watcher\n")
    await eventually(() => second.length > before, "recovered root watcher did not fire")
    assert.equal(second.at(-1), undefined)
  })
}

test("non-recursive mode skips untracked nested repositories and pauses when directory counts exceed maxDirectories", async context => {
  const activeWatches = new Set<string>()
  const original = fs.watch
  const mock = context.mock.method(fs, "watch", (...args: Parameters<typeof fs.watch>) => {
    const target = String(args[0])
    const watcher = original(...args)
    activeWatches.add(target)
    const close = watcher.close.bind(watcher)
    watcher.close = () => { activeWatches.delete(target); close() }
    return watcher
  })
  syncBuiltinESMExports()
  context.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-watch-")))
  const inspection = new GitInspection(2, { recursive: false })
  context.after(async () => {
    inspection.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await repository(root)
  const nestedRepo = join(root, "untracked-repo")
  await repository(nestedRepo)
  await mkdir(join(nestedRepo, "inside"))
  await mkdir(join(root, "allowed"))
  const errors: string[] = []
  const stop = await inspection.watch([root], error => { if (error) errors.push(error) })
  assert.deepEqual(errors, [])
  assert.equal(activeWatches.has(nestedRepo), false)
  assert.equal(activeWatches.has(join(nestedRepo, "inside")), false)
  assert.equal(activeWatches.has(join(root, "allowed")), true)
  stop()
  await mkdir(join(root, "overflow"))
  const overflowErrors: (string | undefined)[] = []
  const stopOverflow = await inspection.watch([root], error => overflowErrors.push(error))
  context.after(stopOverflow)
  assert.ok(overflowErrors.some(error => error?.includes("too many directories to watch automatically")))
  assert.equal(activeWatches.size, 0)
  assert.equal((await inspection.status("1", [root])).repositories.length, 1)
})

test("recursive mode ignores changes inside untracked nested repositories without directory-count limits", async context => {
  const callbacks = controlledWatches(context)
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-git-watch-")))
  const inspection = new GitInspection(2, { recursive: true })
  context.after(async () => {
    inspection.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await repository(root)
  for (const dir of ["a/b/c", "d/e/f"]) await mkdir(join(root, dir), { recursive: true })
  const nestedRepo = join(root, "untracked-repo")
  await repository(nestedRepo)
  await mkdir(join(nestedRepo, "inside"))

  let events = 0
  const errors: string[] = []
  const stop = await inspection.watch([root], error => { events++; if (error) errors.push(error) })
  context.after(stop)
  assert.equal(events, 1, "the initial watch invalidates provisional reads")
  events = 0
  assert.deepEqual(errors, [])
  assert.deepEqual([...callbacks.keys()], [root])

  const initial = (await inspection.status("1", [root])).repositories[0]!
  assert.ok(initial.changes.some(change => change.path === "untracked-repo/"))
  const notifyRoot = () => callbacks.get(root)!

  await writeFile(join(nestedRepo, "inside", "nested.txt"), "inside nested repo\n")
  await writeFile(join(nestedRepo, ".gitignore"), "*.tmp\n")
  await writeFile(join(nestedRepo, ".git", "logs", "HEAD"), "nested reflog\n")
  notifyRoot()("rename", join("untracked-repo", "inside", "nested.txt"))
  notifyRoot()("rename", join("untracked-repo", ".gitignore"))
  notifyRoot()("change", join("untracked-repo", ".git", "HEAD"))
  notifyRoot()("rename", join("untracked-repo", ".git", "index.lock"))
  notifyRoot()("change", join("untracked-repo", ".git", "logs", "HEAD"))
  notifyRoot()("change", "untracked-repo")
  await delay(80)
  assert.equal(events, 0)
  assert.equal((await inspection.status("1", [root])).repositories[0], initial)

  // Removing the nested `.git` directory exposes its working tree to the outer repository.
  await rm(join(nestedRepo, ".git"), { recursive: true, force: true })
  notifyRoot()("rename", join("untracked-repo", ".git"))
  await eventually(() => events > 0, "removing nested .git did not invalidate outer repository status")
  const exposed = (await inspection.status("1", [root])).repositories[0]!
  assert.ok(exposed.changes.some(change => change.path === "untracked-repo/inside/nested.txt"))

  const afterExpose = events
  await writeFile(join(nestedRepo, "inside", "nested.txt"), "now outer untracked\nsecond line\n")
  notifyRoot()("change", join("untracked-repo", "inside", "nested.txt"))
  await eventually(() => events > afterExpose, "formerly nested repository file edit did not invalidate outer status")
  assert.deepEqual(errors, [])
})
