import assert from "node:assert/strict"
import test from "node:test"
import { type Cache, cacheFamily, staleCaches } from "./ci-prune-caches.ts"

const hash = (seed: string) => seed.repeat(64).slice(0, 64)

test("Cargo cache families group changing inputs by role and platform", () => {
  assert.equal(cacheFamily("v0-rust-test-Linux-x64-b020bd42-86efabf1"), "v0-rust-test-Linux-x64")
  assert.equal(cacheFamily("v0-rust-test-Windows_NT-x64-e52fca1b-39defabf"), "v0-rust-test-Windows_NT-x64")
  assert.equal(cacheFamily("v0-rust-static-Linux-x64-b020bd42-86efabf1"), "v0-rust-static-Linux-x64")
  assert.equal(cacheFamily("v0-rust-test-Linux-arm64-b020bd42-86efabf1"), "v0-rust-test-Linux-arm64")
})

test("stale caches include retired downloads, off-main entries, and older entries per active family", () => {
  let id = 0
  const cache = (key: string, created: string, ref = "refs/heads/main"): Cache =>
    ({ id: ++id, key, ref, created_at: `2026-11-0${created}T00:00:00Z`, size_in_bytes: 1 })
  const cargoDownloads = cache(`cargo-downloads-Windows-X64-${hash("a")}`, "1")
  const pnpmStore = cache(`pnpm-store-Linux-X64-${hash("b")}`, "3")
  const electron = cache("electron-Linux-X64-45.2.2", "1")
  const mise = cache(`mise-v1-linux-x64-ubuntu26-2026.11.9-ci-p692-${hash("c")}`, "1")
  const oldRust = cache("v0-rust-test-Linux-x64-00000000-11111111", "1")
  const newRust = cache("v0-rust-test-Linux-x64-22222222-33333333", "3")
  const middleRust = cache("v0-rust-test-Linux-x64-44444444-55555555", "2")
  const retiredStatic = cache("v0-rust-static-Linux-x64-b020bd42-86efabf1", "3")
  const release = cache("v0-rust-release-Linux-x64-11111111-22222222", "1")
  const pullRequest = cache(newRust.key, "4", "refs/pull/415/merge")
  const tag = cache(newRust.key, "4", "refs/tags/v0.2.1")

  const stale = staleCaches([cargoDownloads, pnpmStore, electron, mise, oldRust, newRust, middleRust, retiredStatic, release, pullRequest, tag])
  assert.deepEqual(new Set(stale), new Set([cargoDownloads, pnpmStore, electron, mise, oldRust, middleRust, retiredStatic, pullRequest, tag]))
  assert.deepEqual(staleCaches([newRust, release]), [])
})

function entry(id: number, family: string, mib: number, accessed = id): Cache {
  return {
    id,
    key: `v0-rust-${family}-11111111-${String(id).padStart(8, "0")}`,
    ref: "refs/heads/main",
    created_at: new Date(id * 1_000).toISOString(),
    last_accessed_at: new Date(accessed * 1_000).toISOString(),
    size_in_bytes: mib * 1024 ** 2,
  }
}

test("retired Darwin release caches never displace Linux-hosted macOS cross-builds", () => {
  const retiredX64 = entry(1, "release-Darwin-x64", 1532)
  const retiredArm64 = entry(2, "release-Darwin-arm64", 1532)
  const retiredIntel = entry(3, "release-intel-Darwin-arm64", 1532)
  const macIntel = entry(4, "release-macos-x64-Linux-x64", 1532)
  const macArm64 = entry(5, "release-macos-arm64-Linux-x64", 1532)
  assert.deepEqual(staleCaches([retiredX64, retiredArm64, retiredIntel, macIntel, macArm64]), [
    retiredX64,
    retiredArm64,
    retiredIntel,
  ])
})

test("only completed uploads replace a platform entry and identical timestamps break ties by ID", () => {
  const old = entry(1, "test-Linux-x64", 1420)
  const newer = { ...entry(2, "test-Linux-x64", 1420), created_at: old.created_at }
  const pending = entry(3, "test-Linux-x64", 0)
  assert.deepEqual(staleCaches([old, pending]), [])
  assert.deepEqual(staleCaches([old, pending, newer]), [old])
  assert.deepEqual(staleCaches([newer, old, pending]), [old])
})

test("7 GiB applies after deduplication, with Intel then Linux release caches sacrificed before tests", () => {
  const windows = entry(1, "test-Windows_NT-x64", 1650)
  const linux = entry(2, "test-Linux-x64", 1420)
  const mac = entry(3, "test-Darwin-arm64", 1260)
  const smoke = entry(4, "release-Linux-x64", 1306)
  const intel = entry(5, "release-macos-x64-Linux-x64", 1532)
  const atLimit = [windows, linux, mac, smoke, intel]
  assert.deepEqual(staleCaches(atLimit), [])
  const replacement = entry(6, "test-Linux-x64", 1420)
  assert.deepEqual(staleCaches([...atLimit, replacement]), [linux])
  const extraByte = { ...replacement, size_in_bytes: replacement.size_in_bytes + 1 }
  assert.deepEqual(staleCaches([...atLimit, extraByte]), [linux, intel])
  assert.deepEqual(staleCaches([...atLimit, entry(7, "test-Linux-x64", 3000)]), [linux, intel, smoke])
})

test("an oversized test set keeps the most recently used platforms and respects unrelated caches", () => {
  const active = entry(1, "test-Windows_NT-x64", 2500, 8)
  const idle = entry(2, "test-Darwin-arm64", 2300)
  const linux = entry(3, "test-Linux-x64", 2000)
  const other = { ...entry(4, "other", 250), key: "other-tool-11111111" }
  const second = { ...entry(5, "other", 250), key: "other-tool-22222222" }
  assert.deepEqual(staleCaches([active, idle, linux, other, second]), [idle])
  assert.deepEqual(staleCaches([{ ...other, size_in_bytes: 8 * 1024 ** 3 }]), [])
})
