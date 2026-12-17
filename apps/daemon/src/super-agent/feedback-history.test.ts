import assert from "node:assert/strict"
import test from "node:test"
import { SuperFeedbackHub } from "./feedback.ts"
import { appendInactiveWindow } from "./follow-up-schedules.ts"

test("feedback replays exactly the retained cursors and isolates successive subscribers", t => {
  const hub = new SuperFeedbackHub()
  t.after(() => hub.close())
  function replay(afterCursor: number, previewGeneration?: string) {
    const { initial, unsubscribe } = hub.subscribe("user", "workspace", { afterCursor, previewGeneration }, () => {})
    unsubscribe()
    return initial
  }
  const { previewGeneration } = replay(0)
  for (let cursor = 1; cursor <= 513; cursor++) hub.notifySnapshotDirty("user", "workspace", String(cursor))
  assert.equal(replay(0).resyncRequired, true)
  const retained = replay(1)
  assert.equal(retained.resyncRequired, false)
  assert.deepEqual(retained.events.map(e => e.cursor), Array.from({ length: 512 }, (_, i) => i + 2))
  assert.equal(replay(2).events[0]?.cursor, 3)
  Object.assign(retained.events.at(-1)!.event, { sourceMessageId: "changed" })
  assert.deepEqual(replay(512).events, [{ cursor: 513, event: { type: "snapshot_dirty", sourceMessageId: "513" } }])
  assert.deepEqual(replay(513).events, [])
  assert.equal(replay(514).resyncRequired, true)
  hub.resetPreviewGeneration("user", "workspace")
  assert.equal(replay(513, previewGeneration).resyncRequired, true)
  assert.equal(replay(512).resyncRequired, true)
  hub.notifySnapshotDirty("user", "workspace")
  assert.equal(replay(513).events[0]?.cursor, 514)
})

test("closing an inactive interval retains only the latest 50 windows without changing saved history", () => {
  const window = (i: number) => ({ from: String(i), to: String(i + 1), reason: "schedule_paused" as const })
  let history = appendInactiveWindow(undefined, window(0))
  for (let i = 1; i < 50; i++) history = appendInactiveWindow(history, window(i))
  const next = appendInactiveWindow(history, window(50))
  assert.deepEqual(history[0], window(0))
  assert.deepEqual(next, Array.from({ length: 50 }, (_, i) => window(i + 1)))
})
