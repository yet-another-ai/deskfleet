import { DiffFile } from "@git-diff-view/vue"
import { LRUCache } from "lru-cache"
import { onScopeDispose } from "vue"
import type { GitFileDiff } from "@deskfleet/protocol/git"
import type { GitDiffBundle, GitDiffSource } from "./git-diff-bundle.ts"
import { prepareGitDiff } from "./git-diff-lines.ts"

interface Job {
  diff: GitFileDiff
  source: GitDiffSource
  publish?: (file: DiffFile | null) => void
}

/** One lazy worker per review. Queue locally so collapsed or superseded
 * cards can cancel before we copy any file content to the worker. */
export function useGitDiffWorker() {
  let worker: Worker | undefined
  let active: Job | undefined
  let failed = false
  const queue = new Set<Job>()
  // A virtual row can be remounted with its expanded context. Reusing its
  // bundle avoids replacing the measured row with a small loading indicator.
  // useSessionGit keeps diff identity only while the entire response matches.
  const recent = new LRUCache<GitFileDiff, GitDiffBundle>({ max: 4 })

  function stop() {
    worker?.terminate()
    worker = undefined
    active = undefined
    queue.clear()
    recent.clear()
  }
  onScopeDispose(stop)

  function fail() {
    failed = true
    active?.publish?.(null)
    for (const job of queue) job.publish?.(null)
    stop()
  }
  function pump() {
    if (active || !queue.size) return
    try {
      if (!worker) {
        worker = new Worker(new URL("./git-diff.worker.ts", import.meta.url), { type: "module" })
        worker.onerror = worker.onmessageerror = fail
        worker.onmessage = (event: MessageEvent<GitDiffBundle | null>) => {
          // A cancelled job doesn't need its result deserialized.
          if (active?.publish) {
            const bundle = event.data
            if (bundle) recent.set(active.diff, bundle)
            active.publish(bundle ? DiffFile.createInstance({}, bundle) : null)
          }
          active = undefined
          pump()
        }
      }
      active = queue.values().next().value!
      queue.delete(active)
      worker.postMessage(active.source)
    } catch {
      fail()
    }
  }

  if (typeof Worker === "undefined") return undefined
  return (diff: GitFileDiff, publish: (file: DiffFile | null) => void) => {
    const cached = recent.get(diff)
    if (cached) {
      publish(DiffFile.createInstance({}, cached))
      return
    }
    const patch = prepareGitDiff(diff.patch).patch
    if (failed || !patch) {
      publish(null)
      return
    }
    const { path, oldContent, newContent } = diff
    const job: Job = { diff, source: { path, oldContent, newContent, patch }, publish }
    queue.add(job)
    pump()
    return () => {
      queue.delete(job)
      job.publish = undefined
    }
  }
}
