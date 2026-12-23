import { describe, expect, test } from "vitest"
import type { GitCommitNode } from "@deskfleet/protocol/git"
import { layoutCommitGraph } from "./commit-graph-layout.ts"

function commit(oid: string, parents: string[] = []): GitCommitNode {
  return {
    oid,
    parents,
    authorName: "Dev",
    authorEmail: "dev@example.invalid",
    authoredAt: 1_700_000_000,
    subject: `commit ${oid}`,
    refs: [],
  }
}

describe("layoutCommitGraph", () => {
  test("keeps linear history on lane 0 with continuous connections", () => {
    const rows = layoutCommitGraph([
      commit("c3", ["c2"]),
      commit("c2", ["c1"]),
      commit("c1", []),
    ])
    expect(rows.map(r => r.lane)).toEqual([0, 0, 0])
    expect(rows.map(r => r.maxLanes)).toEqual([1, 1, 1])
    expect(rows[0]!.segments).toEqual([{ kind: "out", fromLane: 0, toLane: 0, colorIndex: 0 }])
    expect(rows[1]!.segments).toEqual([
      { kind: "in", fromLane: 0, toLane: 0, colorIndex: 0 },
      { kind: "out", fromLane: 0, toLane: 0, colorIndex: 0 },
    ])
    expect(rows[2]!.segments).toEqual([{ kind: "in", fromLane: 0, toLane: 0, colorIndex: 0 }])
  })

  test("forks merge parent into a second lane and reconnects at merge base", () => {
    const rows = layoutCommitGraph([
      commit("merge", ["main2", "feat1"]),
      commit("feat1", ["base"]),
      commit("main2", ["base"]),
      commit("base", []),
    ])
    expect(rows.map(r => ({ oid: r.commit.oid, lane: r.lane }))).toEqual([
      { oid: "merge", lane: 0 },
      { oid: "feat1", lane: 1 },
      { oid: "main2", lane: 0 },
      { oid: "base", lane: 1 },
    ])
    expect(rows[0]!.segments).toContainEqual({ kind: "out", fromLane: 0, toLane: 1, colorIndex: 1 })
    expect(rows[1]!.segments).toContainEqual({ kind: "through", lane: 0, colorIndex: 0 })
    expect(rows[2]!.segments).toContainEqual({ kind: "out", fromLane: 0, toLane: 1, colorIndex: 0 })
    expect(rows[3]!.segments).toContainEqual({ kind: "in", fromLane: 1, toLane: 1, colorIndex: 1 })
  })
})
