// Delete unused GitHub Actions caches to free quota for active entries.
//
// Only main writes caches. Pull requests and tags restore main's entries, and
// an entry saved on any other ref is visible only to that ref. Remove retired
// download caches, then keep the newest main entry from each active family
// within the retained cache budget.

import { pathToFileURL } from "node:url"

export interface Cache {
  id: number
  key: string
  ref: string
  created_at: string
  last_accessed_at?: string
  size_in_bytes: number
}

const mainRef = "refs/heads/main"
// Leave about 3 GiB for uploads that overlap before old entries can be removed.
const budgetBytes = 7 * 1024 ** 3
const retiredCache = /^(?:cargo-downloads-|electron-|mise-v1-|pnpm-store-|v0-rust-static-|v0-rust-release-(?:intel-)?Darwin-(?:x64|arm64)-)/u
const cargoCache = /^v0-rust-(?:test|release)-/u

/** The cache key without the segments that change with its inputs. */
export function cacheFamily(key: string): string {
  // Drop the trailing input hash or version.
  const family = key.replace(/-(?:[0-9a-f]{8,}|\d+(?:\.\d+)+)$/u, "")
  // rust-cache appends an environment hash before the lockfile hash.
  return family.startsWith("v0-rust-") ? family.replace(/-[0-9a-f]{8}$/u, "") : family
}

// Discard the scheduled Intel cross-build release cache first, then other release builds.
// Keep frequently used platform tests ahead of less recently restored tests.
function priority(cache: Cache): number {
  const family = cacheFamily(cache.key)
  if (family === "v0-rust-release-macos-x64-Linux-x64") return 0
  if (family.startsWith("v0-rust-release-")) return 1
  return 2
}

function lastUse(cache: Cache): number {
  return Date.parse(cache.last_accessed_at ?? cache.created_at)
}

function totalBytes(caches: readonly Cache[]): number {
  return caches.reduce((total, cache) => total + cache.size_in_bytes, 0)
}

export function staleCaches(caches: readonly Cache[]): Cache[] {
  const stale: Cache[] = []
  const newest = new Map<string, Cache>()
  let bytes = 0
  for (const cache of caches) {
    // An incomplete upload must never displace the last usable entry.
    if (cache.size_in_bytes === 0) continue
    if (cache.ref !== mainRef || retiredCache.test(cache.key)) {
      stale.push(cache)
      continue
    }
    if (!cargoCache.test(cache.key)) {
      bytes += cache.size_in_bytes
      continue
    }
    const family = cacheFamily(cache.key)
    const current = newest.get(family)
    if (!current) {
      newest.set(family, cache)
    } else if (Date.parse(cache.created_at) > Date.parse(current.created_at) ||
        (cache.created_at === current.created_at && cache.id > current.id)) {
      stale.push(current)
      newest.set(family, cache)
    } else {
      stale.push(cache)
    }
  }
  const candidates = [...newest.values()]
    .sort((a, b) => priority(a) - priority(b) || lastUse(a) - lastUse(b) || a.id - b.id)
  bytes += totalBytes(candidates)
  for (const cache of candidates) {
    if (bytes <= budgetBytes) break
    stale.push(cache)
    bytes -= cache.size_in_bytes
  }
  return stale
}

async function github(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`${process.env.GITHUB_API_URL ?? "https://api.github.com"}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${process.env.GITHUB_TOKEN ?? ""}`,
      "x-github-api-version": "2022-11-28",
    },
  })
  // A concurrent run can delete the same entry first.
  if (!response.ok && !(response.status === 404 && init.method === "DELETE")) {
    throw new Error(`${init.method ?? "GET"} ${path}: ${response.status} ${await response.text()}`)
  }
  return response
}

async function listCaches(repository: string): Promise<Cache[]> {
  // Concurrent restores change the default access-time ordering. Never
  // mistake a repeated ID on the next page for a superseded cache.
  const caches = new Map<number, Cache>()
  for (let page = 1; ; page++) {
    const response = await github(`/repos/${repository}/actions/caches?sort=created_at&direction=asc&per_page=100&page=${page}`)
    const body = await response.json() as { actions_caches: Cache[] }
    for (const cache of body.actions_caches) caches.set(cache.id, cache)
    if (body.actions_caches.length < 100) return [...caches.values()]
  }
}

async function main(): Promise<void> {
  const repository = process.env.GITHUB_REPOSITORY
  if (!repository) throw new Error("Set GITHUB_REPOSITORY to owner/name")
  const dryRun = process.argv.includes("--dry-run")
  const caches = await listCaches(repository)
  const stale = staleCaches(caches)
  const kept = caches.filter(cache => !stale.includes(cache))
  const mebibytes = (items: readonly Cache[]) => (totalBytes(items) / 2 ** 20).toFixed(0)
  for (const cache of stale) {
    console.log(`${dryRun ? "Would delete" : "Deleting"} ${cache.key} (${cache.ref}, ${cache.created_at})`)
    if (!dryRun) await github(`/repos/${repository}/actions/caches/${cache.id}`, { method: "DELETE" })
  }
  if (totalBytes(kept) > budgetBytes) console.warn("::warning::Caches outside the Cargo budget exceed 7 GiB")
  console.log(`Kept ${kept.length} caches (${mebibytes(kept)} MiB); ` +
    `${dryRun ? "would delete" : "deleted"} ${stale.length} (${mebibytes(stale)} MiB).`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main()
