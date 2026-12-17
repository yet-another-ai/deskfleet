import assert from "node:assert/strict"
import test from "node:test"
import { BoundedMap } from "./bounded-map.ts"

test("refreshing a full map preserves other entries and eviction follows first insertion", () => {
  const cache = new BoundedMap<string, number>(3)
  cache.set("a", 1).set("b", 2).set("c", 3)
  cache.set("b", 20)
  assert.equal(cache.get("a"), 1)
  assert.equal(cache.size, 3)
  cache.set("d", 4)
  assert.deepEqual([...cache], [["b", 20], ["c", 3], ["d", 4]])
})
