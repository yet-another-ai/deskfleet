import type { GitCommitNode } from "@deskfleet/protocol/git"

export type CommitGraphSegment =
  | { kind: "through"; lane: number; colorIndex: number }
  | { kind: "in"; fromLane: number; toLane: number; colorIndex: number }
  | { kind: "out"; fromLane: number; toLane: number; colorIndex: number }

export interface CommitGraphRow {
  commit: GitCommitNode
  lane: number
  colorIndex: number
  maxLanes: number
  segments: CommitGraphSegment[]
}

interface ActiveLane {
  oid: string
  colorIndex: number
}

const PALETTE_SIZE = 6

function allocateLane(lanes: (ActiveLane | null)[], entry: ActiveLane): number {
  const empty = lanes.indexOf(null)
  if (empty >= 0) {
    lanes[empty] = entry
    return empty
  }
  lanes.push(entry)
  return lanes.length - 1
}

function trimTrailingEmpty(lanes: (ActiveLane | null)[]): void {
  while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()
}

/**
 * Compute continuous per-row swimlane coordinates for a `--topo-order` commit list.
 * Each row connects cleanly to the rows directly above and below it.
 */
export function layoutCommitGraph(commits: readonly GitCommitNode[]): CommitGraphRow[] {
  const rows: CommitGraphRow[] = []
  let active: (ActiveLane | null)[] = []
  let nextColor = 0

  for (const commit of commits) {
    const incomingLanes = active.length
    const segments: CommitGraphSegment[] = []

    const matching: number[] = []
    for (let index = 0; index < active.length; index++) {
      if (active[index]?.oid === commit.oid) matching.push(index)
    }

    let nodeLane: number
    let nodeColor: number
    if (matching.length > 0) {
      nodeLane = matching[0]!
      nodeColor = active[nodeLane]!.colorIndex
      for (const laneIndex of matching) {
        segments.push({
          kind: "in",
          fromLane: laneIndex,
          toLane: nodeLane,
          colorIndex: active[laneIndex]!.colorIndex,
        })
      }
    } else {
      nodeColor = nextColor++ % PALETTE_SIZE
      const empty = active.indexOf(null)
      nodeLane = empty >= 0 ? empty : active.length
    }

    const next = active.slice()
    for (const laneIndex of matching) next[laneIndex] = null
    while (next.length <= nodeLane) next.push(null)

    for (let laneIndex = 0; laneIndex < next.length; laneIndex++) {
      const surviving = next[laneIndex]
      if (!surviving) continue
      segments.push({ kind: "through", lane: laneIndex, colorIndex: surviving.colorIndex })
    }

    commit.parents.forEach((parentOid, parentIndex) => {
      const existingLane = next.findIndex(entry => entry?.oid === parentOid)
      if (existingLane >= 0) {
        segments.push({
          kind: "out",
          fromLane: nodeLane,
          toLane: existingLane,
          colorIndex: parentIndex === 0 ? nodeColor : next[existingLane]!.colorIndex,
        })
        return
      }
      if (parentIndex === 0 && next[nodeLane] === null) {
        next[nodeLane] = { oid: parentOid, colorIndex: nodeColor }
        segments.push({ kind: "out", fromLane: nodeLane, toLane: nodeLane, colorIndex: nodeColor })
        return
      }
      const branchColor = nextColor++ % PALETTE_SIZE
      const targetLane = allocateLane(next, { oid: parentOid, colorIndex: branchColor })
      segments.push({ kind: "out", fromLane: nodeLane, toLane: targetLane, colorIndex: branchColor })
    })

    trimTrailingEmpty(next)
    const maxLanes = Math.max(incomingLanes, next.length, nodeLane + 1)
    rows.push({ commit, lane: nodeLane, colorIndex: nodeColor, maxLanes, segments })
    active = next
  }

  return rows
}
