import { flushPromises, mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { effectScope } from "vue"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import type { GitDiffRequest } from "@deskfleet/protocol/git"
import { i18n } from "../../i18n/index.ts"
import GitDiffCard from "./GitDiffCard.vue"
import { buildGitDiffBundle, type GitDiffBundle, type GitDiffSource } from "./git-diff-bundle.ts"
import type { GitDiffCard as Card } from "./git-diff-card.ts"
import { useGitDiffWorker } from "./useGitDiffWorker.ts"

const request: GitDiffRequest = { sessionId: "11", repositoryId: "repo", path: "src/app.ts", kind: "unstaged", includeContext: true }
function card(answer: number): Card {
  const before = Array.from({ length: 12 }, (_, index) => `const line${index + 1} = ${index + 1}`)
  const after = before.with(5, `const line6 = ${answer}`)
  const patch = ["@@ -5,3 +5,3 @@", ` ${before[4]}`, `-${before[5]}`, `+${after[5]}`, ` ${before[6]}`, ""].join("\n")
  return {
    request, loading: false, error: null,
    diff: { ...request, patch, binary: false, truncated: false, oldContent: before.join("\n"), newContent: after.join("\n") },
  }
}

// Control delivery while exercising the real worker computation and both clone boundaries.
class DiffWorker {
  pending: GitDiffSource[] = []
  onmessage!: (event: MessageEvent<GitDiffBundle | null>) => void
  onerror!: () => void
  terminate = vi.fn()
  postMessage(source: GitDiffSource) { this.pending.push(structuredClone(source)) }
  complete() {
    const data = structuredClone(buildGitDiffBundle(this.pending.shift()!))
    this.onmessage(new MessageEvent("message", { data }))
  }
}

function review() {
  const worker = new DiffWorker()
  vi.stubGlobal("Worker", function () { return worker })
  const scope = effectScope()
  const prepare = scope.run(useGitDiffWorker)!
  const view = mount(GitDiffCard, {
    props: {
      change: { path: request.path, kind: request.kind, status: "modified", additions: 1, deletions: 1 },
      repositoryId: request.repositoryId, expanded: true, connected: true, panelError: null, card: card(42), prepare,
    },
    global: { plugins: [createPinia(), i18n], stubs: { teleport: { inheritAttrs: false, template: "<slot />" } } },
  })
  onTestFinished(() => { view.unmount(); scope.stop() })
  return { view, worker, prepare, scope }
}
afterEach(() => { vi.unstubAllGlobals() })

test("renders highlighted worker results and expands surrounding context after cloning", async () => {
  const { view, worker } = review()
  expect(view.find(".git-diff-view").exists()).toBe(false)
  worker.complete()
  await flushPromises()
  expect(view.emitted("ready")).toHaveLength(1)
  expect(view.get(".diff-tailwindcss-wrapper").attributes("data-highlighter")).toBe("shiki")
  expect(view.findAll(".diff-line-syntax-raw").map(line => line.text())).toContain("const line6 = 42")
  expect(view.find("[data-diff-highlight]").exists()).toBe(true)
  expect(view.text()).not.toContain("const line1 = 1")
  await view.get('button[data-title="Expand Up"]').trigger("click")
  await flushPromises()
  expect(view.text()).toContain("const line1 = 1")
  await view.setProps({ expanded: false })
  await view.setProps({ expanded: true })
  await flushPromises()
  expect(worker.pending).toHaveLength(0)
  expect(view.text()).toContain("const line1 = 1")
  await view.setProps({ card: card(43), viewMode: "split" })
  expect(view.get(".split-diff-view").text()).toContain("const line6 = 42")
  worker.complete()
  await flushPromises()
  expect(view.get(".split-diff-view").text()).toContain("const line6 = 43")
  expect(view.text()).not.toContain("const line6 = 42")
})

test("ignores superseded work, skips cancelled queued cards and terminates with the review", async () => {
  const { view, worker, prepare, scope } = review()
  await view.setProps({ card: card(43) })
  await view.setProps({ card: card(44) })
  expect(worker.pending).toHaveLength(1)
  worker.complete()
  await flushPromises()
  expect(view.emitted("ready")).toBeUndefined()
  expect(view.text()).not.toContain("const line6 = 42")
  worker.complete()
  await flushPromises()
  expect(view.text()).toContain("const line6 = 44")
  expect(view.emitted("ready")).toHaveLength(1)

  const publish = vi.fn()
  prepare(card(45).diff!, publish)
  scope.stop()
  expect(worker.terminate).toHaveBeenCalledOnce()
  worker.complete()
  expect(publish).not.toHaveBeenCalled()
})

test("a failed worker leaves active, queued and future diffs readable without syntax highlighting", async () => {
  const { view, worker, prepare } = review()
  const publish = vi.fn()
  prepare(card(43).diff!, publish)
  worker.onerror()
  await flushPromises()
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(publish).toHaveBeenCalledWith(null)
  expect(view.text()).toContain("const line6 = 42")
  expect(view.find(".diff-line-syntax-raw").exists()).toBe(false)
  await view.setProps({ card: card(44) })
  await flushPromises()
  expect(view.text()).toContain("const line6 = 44")
})
