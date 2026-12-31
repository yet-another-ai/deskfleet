import { expect, test } from "vitest"
import type { GitFileChange } from "@deskfleet/protocol/git"
import { DIFF_STAT_BLOCKS, LARGE_DIFF_LINES, diffCollapseReason, diffStatBlocks, gitChangeFingerprint, gitFileResourceRequest, largeDiffPayload } from "./git-diff-review.ts"

const change = (overrides: Partial<GitFileChange> = {}): GitFileChange => ({
  path: "src/app.ts",
  kind: "unstaged",
  status: "modified",
  additions: 10,
  deletions: 2,
  ...overrides,
})

test("auto-collapses deleted, generated/lock, and large files while leaving normal files expandable", () => {
  expect(diffCollapseReason(change())).toBeUndefined()
  expect(diffCollapseReason(change({ status: "deleted" }))).toBe("deleted")
  expect(diffCollapseReason(change({ path: "pnpm-lock.yaml" }))).toBe("generated")
  expect(diffCollapseReason(change({ path: "apps/desktop/dist/main.js" }))).toBe("generated")
  expect(diffCollapseReason(change({ path: "src/assets/sprite.svg.min.css" }))).toBe("generated")
  expect(diffCollapseReason(change({ path: "src/__snapshots__/app.test.tsx.snap" }))).toBe("generated")
  expect(diffCollapseReason(change({ additions: LARGE_DIFF_LINES, deletions: 1 }))).toBe("large")
  expect(diffCollapseReason(change({ additions: LARGE_DIFF_LINES, deletions: 0 }))).toBeUndefined()
  expect(diffCollapseReason(change({ additions: null, deletions: null }))).toBeUndefined()
  expect(diffCollapseReason({ status: "modified", additions: 1, deletions: 0 })).toBeUndefined()
  expect(diffCollapseReason({ status: "deleted" })).toBe("deleted")
  expect(diffCollapseReason({ path: "src/app.ts", status: "modified", additions: 140, deletions: 5 })).toBe("large")
})

test("checks actual hunk and context sizes before automatically rendering a small edit", () => {
  const diff = { sessionId: "11", repositoryId: "repo", path: "file.ts", kind: "unstaged" as const, patch: "@@ -1 +1 @@\n-one\n+two\n", binary: false, truncated: false }
  expect(largeDiffPayload({ ...diff, oldContent: "line\n".repeat(500) })).toBe(false)
  expect(largeDiffPayload({ ...diff, patch: diff.patch.repeat(60) })).toBe(true)
  expect(largeDiffPayload({ ...diff, newContent: "line\n".repeat(41_000) })).toBe(true)
  expect(largeDiffPayload({ ...diff, truncated: true })).toBe(true)
})

test("diffstat produces five deterministic review blocks", () => {
  expect(diffStatBlocks(10, 0)).toEqual(Array(DIFF_STAT_BLOCKS).fill("addition"))
  expect(diffStatBlocks(0, 10)).toEqual(Array(DIFF_STAT_BLOCKS).fill("deletion"))
  expect(diffStatBlocks(1, 1)).toEqual(["addition", "addition", "addition", "deletion", "deletion"])
  expect(diffStatBlocks(1, 100)).toEqual(["addition", "deletion", "deletion", "deletion", "deletion"])
  expect(diffStatBlocks(null, null)).toEqual(Array(DIFF_STAT_BLOCKS).fill("neutral"))
})

test("change fingerprints reset reviewed state only when the summary changes", () => {
  expect(gitChangeFingerprint(change())).toBe(gitChangeFingerprint(change()))
  expect(gitChangeFingerprint(change())).not.toBe(gitChangeFingerprint(change({ additions: 11 })))
  expect(gitChangeFingerprint(change())).not.toBe(gitChangeFingerprint(change({ status: "deleted" })))
  expect(gitChangeFingerprint(change({ previousPath: "old.ts" }))).not.toBe(gitChangeFingerprint(change()))
})

test("view-file requests encode path segments while preserving separators and drive prefixes", () => {
  expect(gitFileResourceRequest({
    repositoryRoot: "/code/repo/",
    change: { path: "src/app.ts" },
    sessionId: "11",
    target: { kind: "local" },
  })).toEqual({ target: { kind: "local" }, sessionId: "11", uri: "/code/repo/src/app.ts" })
  expect(gitFileResourceRequest({
    repositoryRoot: "/code/#repo/%20/",
    change: { path: "src/issue#1/%file:123.ts" },
    sessionId: "11",
    target: { kind: "local" },
  })).toEqual({
    target: { kind: "local" },
    sessionId: "11",
    uri: "/code/%23repo/%2520/src/issue%231/%25file%3A123.ts",
  })
  expect(gitFileResourceRequest({
    repositoryRoot: "C:\\#code\\repo%20\\",
    change: { path: "src/lib/app#1%2.ts" },
    sessionId: "11",
    target: { kind: "machine", machineId: "m1", teamId: "t1" },
  })).toEqual({
    target: { kind: "machine", machineId: "m1", teamId: "t1" },
    sessionId: "11",
    uri: "C:\\%23code\\repo%2520\\src\\lib\\app%231%252.ts",
  })
  expect(gitFileResourceRequest({
    repositoryRoot: "C:\\code\\repo\\",
    change: { path: "src/lib/app.ts" },
    sessionId: "11",
    target: { kind: "machine", machineId: "m1", teamId: "t1" },
  })).toEqual({
    target: { kind: "machine", machineId: "m1", teamId: "t1" },
    sessionId: "11",
    uri: "C:\\code\\repo\\src\\lib\\app.ts",
  })
})
