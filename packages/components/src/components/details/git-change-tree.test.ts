import { expect, test } from "vitest"
import type { GitFileChange } from "@deskfleet/protocol/git"
import { buildChangeTree, changePathMatcher, filterChangeTree, flattenChangeTree } from "./git-change-tree.ts"

const change = (path: string, kind: GitFileChange["kind"] = "unstaged"): GitFileChange => ({
  path,
  kind,
  status: "modified",
  additions: 1,
  deletions: 1,
})

test("compresses single-child directory chains into one row while keeping branch points", () => {
  const chain = buildChangeTree([
    change("apps/daemon/src/main.ts"),
    change("apps/daemon/src/util.ts"),
  ])
  expect(chain.directories).toHaveLength(1)
  expect(chain.directories[0]).toMatchObject({ name: "apps/daemon/src", path: "apps/daemon/src" })
  expect(flattenChangeTree(chain, {}, path => path)).toEqual([
    expect.objectContaining({ type: "directory", depth: 0, name: "apps/daemon/src", path: "apps/daemon/src" }),
    expect.objectContaining({ type: "file", depth: 1, name: "main.ts", path: "apps/daemon/src/main.ts" }),
    expect.objectContaining({ type: "file", depth: 1, name: "util.ts", path: "apps/daemon/src/util.ts" }),
  ])

  const branched = buildChangeTree([
    change("apps/daemon/src/main.ts"),
    change("apps/package.json"),
  ])
  const rows = flattenChangeTree(branched, {}, path => path)
  expect(rows.map(row => `${row.type}:${row.name}:${row.path}`)).toEqual([
    "directory:apps:apps",
    "directory:daemon/src:apps/daemon/src",
    "file:main.ts:apps/daemon/src/main.ts",
    "file:package.json:apps/package.json",
  ])

  const uncompressed = buildChangeTree([change("apps/daemon/src/main.ts")], { compress: false })
  expect(flattenChangeTree(uncompressed, {}, path => path).map(row => row.path)).toEqual([
    "apps",
    "apps/daemon",
    "apps/daemon/src",
    "apps/daemon/src/main.ts",
  ])
})

test("collapsing a compressed directory hides its files using the deepest path as the key", () => {
  const tree = buildChangeTree([change("apps/daemon/src/main.ts")])
  const collapsed = { "apps/daemon/src": true as const }
  expect(flattenChangeTree(tree, collapsed, path => path)).toEqual([
    expect.objectContaining({ type: "directory", path: "apps/daemon/src", collapsed: true }),
  ])
})

test("filters by filename and path, re-compresses matches, and supports search options", () => {
  const tree = buildChangeTree([
    change("apps/daemon/src/main.ts"),
    change("apps/daemon/src/Util.ts"),
    change("packages/components/Button.vue"),
  ])
  expect(filterChangeTree(tree, "util").directories).toEqual([
    expect.objectContaining({ name: "apps/daemon/src", path: "apps/daemon/src", directories: [] }),
  ])
  expect(flattenChangeTree(filterChangeTree(tree, "components/button"), {}, path => path).map(row => row.path)).toEqual([
    "packages/components",
    "packages/components/Button.vue",
  ])
  expect(flattenChangeTree(filterChangeTree(tree, "UTIL", { caseSensitive: true }), {}, path => path)).toEqual([])
  expect(flattenChangeTree(filterChangeTree(tree, "Util", { caseSensitive: true }), {}, path => path).map(row => row.name)).toEqual([
    "apps/daemon/src",
    "Util.ts",
  ])
  expect(flattenChangeTree(filterChangeTree(tree, "main", { wholeWord: true }), {}, path => path).map(row => row.path)).toEqual([
    "apps/daemon/src",
    "apps/daemon/src/main.ts",
  ])
  expect(flattenChangeTree(filterChangeTree(tree, "\\.vue$", { regex: true }), {}, path => path).map(row => row.path)).toEqual([
    "packages/components",
    "packages/components/Button.vue",
  ])
  expect(filterChangeTree(tree, "missing")).toEqual({ directories: [], files: [] })
  expect(filterChangeTree(tree, "[", { regex: true })).toBe(tree)
  expect(filterChangeTree(tree, "   ")).toBe(tree)
  expect(() => changePathMatcher("[", { regex: true })).toThrow()
})
