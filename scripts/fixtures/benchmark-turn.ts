import assert from "node:assert/strict"
import { readdir, readlink } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import type { IceServer } from "../../crates/node/index.ts"

/** Share the short-lived test credentials used by the native relay smoke. */
export function testTurn(): IceServer {
  const { DESKFLEET_TEST_TURN_URL: url, DESKFLEET_TEST_TURN_USERNAME: username, DESKFLEET_TEST_TURN_PASSWORD: credential } = process.env
  assert.ok(username && credential && url, "Set DESKFLEET_TEST_TURN_{URL,USERNAME,PASSWORD} for the local coturn fixture")
  assert.match(url, /^turn:127\.0\.0\.1:\d+\?transport=udp$/u)
  return { urls: [url], username, credential }
}

// Count open sockets and files (including deleted staging files). Exclude
// process-lifetime eventfds and pipes created by the async runtime on first use.
async function descriptors() {
  const paths: string[] = []
  for (const fd of await readdir("/proc/self/fd")) {
    try {
      const path = await readlink(`/proc/self/fd/${fd}`)
      if (path.startsWith("socket:[") || path.startsWith("/")) paths.push(path)
    } catch (error) {
      // readdir's own descriptor has already gone away.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  return paths
}

export async function watchDescriptors() {
  const baseline = await descriptors()
  return async () => {
    // The native peer close promise can settle before the last UDP task exits.
    for (let retry = 0; ; retry++) {
      const current = await descriptors()
      for (const path of baseline) {
        const index = current.indexOf(path)
        if (index >= 0) current.splice(index, 1)
      }
      if (!current.length || retry === 100) {
        assert.deepEqual(current, [], "Unreleased peer or file descriptors")
        console.log(JSON.stringify({ event: "cleanup", leakedDescriptors: current.length }))
        return
      }
      await delay(20)
    }
  }
}
