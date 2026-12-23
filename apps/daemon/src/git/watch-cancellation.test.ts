import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import files from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { setImmediate as nextTurn } from "node:timers/promises"
import { GitWatch, type GitWatchHooks } from "./watch.ts"

const root = join(process.cwd(), "checkout")
const metadata = join(root, ".git")

// Control the exact point at which the last viewer detaches, independent of
// platform-specific filesystem events and directory iteration order.
function fixture(t: TestContext, hooks: GitWatchHooks = {}) {
  const active = new Set<string>()
  const resolved: string[] = []
  const events: (string | undefined)[] = []
  t.mock.method(fs, "watch", (path: string) => {
    active.add(path)
    return Object.assign(new EventEmitter(), { close: () => active.delete(path) })
  })
  t.mock.method(files, "realpath", async (path: string) => { resolved.push(path); return path })
  const watcher = new GitWatch(root, error => events.push(error), undefined, {
    recursive: false,
    watchState: async () => ({ tracked: [], submodules: [], metadata: [metadata] }),
    ignoredPaths: async () => new Set(),
    ...hooks,
  })
  t.after(() => {
    watcher.close()
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return { watcher, active, resolved, events }
}

test("closing during a directory read skips siblings in the same scan and their ignore checks", async t => {
  const ignored: string[][] = []
  const f = fixture(t, { ignoredPaths: async (_, paths) => { ignored.push(paths); return new Set() } })
  const reads: string[] = []
  t.mock.method(files, "readdir", async (directory: string) => {
    reads.push(directory)
    if (directory === root) return ["a", "b"].map(name => ({ name, isDirectory: () => true }))
    f.watcher.close()
    return [{ name: "file", isDirectory: () => false }]
  })
  syncBuiltinESMExports()
  await f.watcher.start()
  assert.deepEqual(reads, [root, join(root, "a")])
  assert.deepEqual(ignored, [[join(root, "a"), join(root, "b")]])
  assert.deepEqual(f.resolved, [root])
  assert.equal(f.active.size, 0)
  assert.deepEqual(f.events, [])
})

test("closing during submodule discovery cannot create child watchers or continue to metadata", async t => {
  const f = fixture(t, {
    recursive: true,
    watchState: async path => ({ tracked: [], submodules: path === root ? ["child", "sibling"] : [], metadata: [metadata] }),
  })
  const probes: string[] = []
  t.mock.method(files, "lstat", async (path: string) => {
    probes.push(path)
    f.watcher.close()
    return { isDirectory: () => true }
  })
  syncBuiltinESMExports()
  await f.watcher.start()
  assert.deepEqual(probes, [join(root, "child")])
  assert.deepEqual(f.resolved, [root])
  assert.equal(f.active.size, 0)
  assert.deepEqual(f.events, [])
})

test("closing during a metadata rebuild skips external ignores and suppresses late failures", async t => {
  const excludesFile = join(process.cwd(), "ignore", "global")
  const f = fixture(t, { watchState: async () => ({ tracked: [], submodules: [], metadata: [metadata], excludesFile }) })
  let rebuilding = false
  t.mock.method(files, "readdir", async (path: string) => {
    if (rebuilding && path === join(metadata, "refs")) {
      f.watcher.close()
      throw Object.assign(new Error("removed"), { code: "ENOENT" })
    }
    return []
  })
  syncBuiltinESMExports()
  await f.watcher.start()
  assert.ok(f.active.size > 0)
  f.resolved.length = 0
  rebuilding = true
  await f.watcher.start()
  assert.deepEqual(f.resolved, [root, metadata])
  assert.equal(f.active.size, 0)
  assert.deepEqual(f.events, [])
})

test("closing interrupts a pending config lock retry without another scan", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let attempts = 0
  const f = fixture(t, { watchState: async () => {
    attempts++
    throw new Error("unable to access '.git/config': Permission denied")
  } })
  syncBuiltinESMExports()
  const started = f.watcher.start()
  await nextTurn()
  assert.equal(attempts, 1)
  f.watcher.close()
  // No clock advance: close itself must release the retry wait.
  await started
  assert.equal(attempts, 1)
  assert.equal(f.active.size, 0)
  assert.deepEqual(f.events, [])
})
