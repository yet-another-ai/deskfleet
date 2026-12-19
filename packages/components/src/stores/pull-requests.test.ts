import { configureClient, getClient } from "@deskfleet/client/platform"
import { CentralRequestError, requestDiagnostics } from "@deskfleet/client/request-diagnostics"
import type { CatalogSnapshot } from "@deskfleet/client/catalog"
import type { GithubAppSettings, GithubPullRequest, GithubPullRequestQuery } from "@deskfleet/client/central"
import { useEventBus } from "@vueuse/core"
import { flushPromises } from "@vue/test-utils"
import { createPinia, disposePinia, type Pinia } from "pinia"
import { createApp } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { accountSessionKey, createAccountSession, type AccountSession } from "../composables/useAccountSession.ts"
import { githubSettingsChanged } from "../services/github-settings-events.ts"
import { catalogFixture } from "../test/catalog.ts"
import { fakeCentral, machineFixture } from "../test/central.ts"
import { deferred } from "../test/desktop-media.ts"
import { useFleetStore } from "./fleet.ts"
import { usePullRequestsStore } from "./pull-requests.ts"

const host = getClient()
let pinia: Pinia
let account: AccountSession
const settings: GithubAppSettings = { configured: true, authorized: true, actAsYou: true, login: "octocat", manageUrl: null }
const pullRequest: GithubPullRequest = { number: 78, title: "Show PR status", url: "https://github.com/acme/app/pull/78", state: "open" }
function catalog(branch = "feature", sessionIds = ["30"]): CatalogSnapshot {
  return { ...catalogFixture(), githubBranches: sessionIds.map(sessionId => ({ sessionId, repositories: [{ repository: "acme/app", headRepository: "ada/app", branch }] })) }
}
function visible(value: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value })
  document.dispatchEvent(new Event("visibilitychange"))
}
beforeEach(() => { pinia = createPinia(); visible("visible") })
afterEach(() => {
  disposePinia(pinia); account?.dispose(); configureClient(host)
  vi.useRealTimers(); vi.restoreAllMocks(); visible("visible")
})
async function setup(initialSettings = settings) {
  configureClient({ ...host, target: { id: "m1", local: false } })
  const fake = fakeCentral({ machines: [machineFixture("m1", "team-1", "Laptop"), machineFixture("m2", "team-1", "Server")] })
  const githubSettings = vi.fn(async (): Promise<GithubAppSettings> => ({ ...initialSettings }))
  const githubPullRequest = vi.fn(async (_query: GithubPullRequestQuery): Promise<{ pullRequest: GithubPullRequest | null }> => ({ pullRequest }))
  const readCatalog = vi.fn(async (_teamId: string, machineId: string) => ({ machineId, snapshot: catalog("remote"), lastObservedAt: "now" }))
  fake.central.githubSettings = githubSettings
  fake.central.githubPullRequest = githubPullRequest
  fake.central.catalog = readCatalog
  account = createAccountSession(fake.central)
  await flushPromises()
  const app = createApp({}).use(pinia).provide(accountSessionKey, account)
  const store = app.runWithContext(() => usePullRequestsStore(pinia))
  const fleet = useFleetStore(pinia)
  fleet.catalog = catalog("feature", ["30", "31"])
  return { store, fleet, fake, githubSettings, githubPullRequest, readCatalog }
}

test("deduplicates the same branch across rows and keeps machine-local Session IDs separate", async () => {
  const { store, githubPullRequest, readCatalog } = await setup()
  store.observe("m1", "30"); store.observe("m1", "30"); store.observe("m1", "31"); store.observe("m2", "30")
  githubPullRequest.mockImplementation(async query => ({ pullRequest: { ...pullRequest, number: query.branch === "remote" ? 90 : 78 } }))
  await flushPromises()
  expect(githubPullRequest).toHaveBeenCalledTimes(2)
  expect(githubPullRequest).toHaveBeenCalledWith({ owner: "acme", repo: "app", headOwner: "ada", branch: "feature" })
  expect(store.forSession("m1", "30")[0]?.number).toBe(78)
  expect(store.forSession("m2", "30")[0]?.number).toBe(90)
  expect(readCatalog).toHaveBeenCalledExactlyOnceWith("team-1", "m2")
  await store.refresh()
  expect(readCatalog).toHaveBeenCalledOnce()
})

test("requires the App grant and Act as you, and clears immediately when it is disabled", async () => {
  const { store, fake, githubPullRequest, readCatalog } = await setup({ ...settings, actAsYou: false })
  store.observe("m1", "30"); store.observe("m2", "30")
  await flushPromises()
  expect(githubPullRequest).not.toHaveBeenCalled(); expect(readCatalog).not.toHaveBeenCalled()
  useEventBus(githubSettingsChanged).emit({ central: fake.central, settings })
  await flushPromises()
  expect(store.forSession("m1", "30")).toHaveLength(1)
  useEventBus(githubSettingsChanged).emit({ central: fake.central, settings: { ...settings, actAsYou: false } })
  expect(store.forSession("m1", "30")).toEqual([])
})

test("late results cannot cross logout or account changes", async () => {
  const { store, githubPullRequest } = await setup()
  const pending = deferred<{ pullRequest: GithubPullRequest | null }>()
  githubPullRequest.mockReturnValueOnce(pending.promise)
  store.observe("m1", "30"); await flushPromises()
  const user = account.account.value.user!
  account.account.value = { ...account.account.value, user: undefined }
  pending.resolve({ pullRequest }); await flushPromises()
  expect(store.forSession("m1", "30")).toEqual([])
  githubPullRequest.mockResolvedValue({ pullRequest: null })
  account.account.value = { ...account.account.value, user: { ...user, id: "other" } }
  await flushPromises()
  expect(store.forSession("m1", "30")).toEqual([])
})

test("polls GitHub while visible, refreshes on focus, and stops after the last row leaves", async () => {
  const { store, githubPullRequest, readCatalog } = await setup()
  vi.useFakeTimers()
  const stop = store.observe("m1", "30")
  await flushPromises()
  githubPullRequest.mockClear()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(githubPullRequest).toHaveBeenCalledOnce()
  visible("hidden"); await flushPromises()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(githubPullRequest).toHaveBeenCalledOnce()
  visible("visible"); await flushPromises()
  expect(githubPullRequest).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new Event("blur")); await flushPromises()
  window.dispatchEvent(new Event("focus")); await flushPromises()
  expect(githubPullRequest).toHaveBeenCalledTimes(3)
  stop(); await flushPromises()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(githubPullRequest).toHaveBeenCalledTimes(3)
  expect(readCatalog).not.toHaveBeenCalled()
})

test("catalog changes while hidden invalidate a pinned machine before visibility resumes", async () => {
  const { store, fake, githubPullRequest, readCatalog } = await setup()
  store.observe("m2", "30"); await flushPromises()
  visible("hidden"); await flushPromises()
  readCatalog.mockResolvedValue({ machineId: "m2", snapshot: catalog("changed"), lastObservedAt: "later" })
  fake.emit({ type: "catalogChanged", teamId: "team-1", machineId: "m2" }); await flushPromises()
  expect(readCatalog).toHaveBeenCalledOnce()
  expect(store.forSession("m2", "30")).toEqual([])
  visible("visible"); await flushPromises()
  expect(readCatalog).toHaveBeenCalledTimes(2)
  expect(githubPullRequest).toHaveBeenLastCalledWith({ owner: "acme", repo: "app", headOwner: "ada", branch: "changed" })
})

test.each(["catalogChanged", "connection"] as const)("%s during a pinned catalog read rereads before using its branch", async type => {
  const { store, fake, githubPullRequest, readCatalog } = await setup()
  const pending = deferred<Awaited<ReturnType<typeof readCatalog>>>()
  readCatalog.mockReturnValueOnce(pending.promise)
  readCatalog.mockResolvedValue({ machineId: "m2", snapshot: catalog("changed"), lastObservedAt: "later" })
  store.observe("m2", "30"); await flushPromises()
  fake.emit(type === "catalogChanged" ? { type, teamId: "team-1", machineId: "m2" } : { type, connected: true })
  pending.resolve({ machineId: "m2", snapshot: catalog("old"), lastObservedAt: "earlier" }); await flushPromises()
  expect(readCatalog).toHaveBeenCalledTimes(2)
  expect(githubPullRequest).toHaveBeenCalled()
  expect(githubPullRequest.mock.calls.every(([query]) => query.branch === "changed")).toBe(true)
})

test("catalog changes while a row is unmounted are read when it is observed again", async () => {
  const { store, fake, githubPullRequest, readCatalog } = await setup()
  const stop = store.observe("m2", "30"); await flushPromises()
  stop(); await flushPromises()
  readCatalog.mockResolvedValue({ machineId: "m2", snapshot: catalog("changed"), lastObservedAt: "later" })
  fake.emit({ type: "catalogChanged", teamId: "team-1", machineId: "m2" }); await flushPromises()
  expect(readCatalog).toHaveBeenCalledOnce()
  store.observe("m2", "30"); await flushPromises()
  expect(readCatalog).toHaveBeenCalledTimes(2)
  expect(githubPullRequest).toHaveBeenLastCalledWith({ owner: "acme", repo: "app", headOwner: "ada", branch: "changed" })
})

test("branch removal and unavailable upstream results leave no indicator", async () => {
  const { store, fleet, githubPullRequest } = await setup()
  store.observe("m1", "30"); await flushPromises()
  expect(store.forSession("m1", "30")).toHaveLength(1)
  fleet.catalog = catalogFixture(); await flushPromises()
  expect(store.forSession("m1", "30")).toEqual([])
  githubPullRequest.mockRejectedValue(new Error("GitHub access unavailable"))
  fleet.catalog = catalog("other"); await flushPromises()
  expect(store.forSession("m1", "30")).toEqual([])
})

test("backs off failing branches across interval and focus refreshes and resets after recovery", async () => {
  const { store, githubPullRequest } = await setup()
  vi.useFakeTimers()
  githubPullRequest.mockRejectedValue(new Error("GitHub unavailable"))
  store.observe("m1", "30"); await flushPromises()
  expect(githubPullRequest).toHaveBeenCalledTimes(1)

  // First failure backs off for 2 minutes; focus, visibility, and 1-minute tick do not retry early.
  window.dispatchEvent(new Event("blur")); window.dispatchEvent(new Event("focus")); await flushPromises()
  visible("hidden"); visible("visible"); await flushPromises()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(githubPullRequest).toHaveBeenCalledTimes(1)

  // At 2 minutes the retry fires; a second failure backs off for 4 minutes.
  await vi.advanceTimersByTimeAsync(60_000)
  expect(githubPullRequest).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(180_000)
  expect(githubPullRequest).toHaveBeenCalledTimes(2)

  // At 4 minutes after the second failure, a successful retry clears the backoff and resumes 60s polling.
  githubPullRequest.mockResolvedValue({ pullRequest })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(githubPullRequest).toHaveBeenCalledTimes(3)
  expect(store.forSession("m1", "30")[0]?.number).toBe(78)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(githubPullRequest).toHaveBeenCalledTimes(4)
})

test("applies a longer per-branch cooldown for HTTP 403 and clears it on GitHub settings changes", async () => {
  const { store, fleet, fake, githubPullRequest } = await setup()
  vi.useFakeTimers()
  fleet.catalog = {
    ...catalogFixture(),
    githubBranches: [
      { sessionId: "30", repositories: [{ repository: "acme/private", headRepository: "acme/private", branch: "locked" }] },
      { sessionId: "31", repositories: [{ repository: "acme/public", headRepository: "acme/public", branch: "healthy" }] },
    ],
  }
  const forbidden = new CentralRequestError("GitHub denied access", requestDiagnostics(undefined, {
    method: "GET", path: "/api/integrations/github/pull-request", elapsedMs: 12, kind: "http", phase: "response_body", status: 403,
  }))
  githubPullRequest.mockImplementation(async query => {
    if (query.branch === "locked") throw forbidden
    return { pullRequest }
  })
  store.observe("m1", "30"); store.observe("m1", "31"); await flushPromises()
  const lockedCalls = () => githubPullRequest.mock.calls.filter(([query]) => query.branch === "locked").length
  const healthyCalls = () => githubPullRequest.mock.calls.filter(([query]) => query.branch === "healthy").length
  expect(lockedCalls()).toBe(1)
  expect(healthyCalls()).toBe(1)

  // After 10 minutes the 403 branch stays in its 15-minute cooldown while the healthy branch keeps polling.
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  expect(lockedCalls()).toBe(1)
  expect(healthyCalls()).toBe(11)

  // Re-authorizing or updating GitHub settings clears the cooldown immediately.
  useEventBus(githubSettingsChanged).emit({ central: fake.central, settings })
  await flushPromises()
  expect(lockedCalls()).toBe(2)
})

test("disables periodic and focus polling when webhooks are configured and refreshes on push events", async () => {
  const { store, fleet, fake, githubPullRequest } = await setup({ ...settings, webhooksConfigured: true })
  vi.useFakeTimers()
  fleet.catalog = {
    ...catalogFixture(),
    githubBranches: [
      { sessionId: "30", repositories: [{ repository: "Acme/App", headRepository: "Ada/App", branch: "feature" }] },
      { sessionId: "31", repositories: [{ repository: "Acme/App", headRepository: "Ada/App", branch: "other" }] },
    ],
  }
  store.observe("m1", "30"); store.observe("m1", "31")
  await flushPromises()
  expect(githubPullRequest).toHaveBeenCalledTimes(2)
  githubPullRequest.mockClear()

  // With webhooks enabled, timers, focus switches, visibility toggles, and new rows do not re-poll cached branches.
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  window.dispatchEvent(new Event("blur")); window.dispatchEvent(new Event("focus")); await flushPromises()
  visible("hidden"); visible("visible"); await flushPromises()
  expect(githubPullRequest).not.toHaveBeenCalled()

  // A webhook push refreshes only the matching branch while visible.
  githubPullRequest.mockResolvedValueOnce({ pullRequest: { ...pullRequest, state: "merged" } })
  fake.emit({ type: "githubPullRequestChanged", owner: "acme", repo: "app", headOwner: "ada", branch: "feature" })
  await flushPromises()
  expect(githubPullRequest).toHaveBeenCalledExactlyOnceWith({ owner: "Acme", repo: "App", headOwner: "Ada", branch: "feature" })
  expect(store.forSession("m1", "30")[0]?.state).toBe("merged")
  githubPullRequest.mockClear()

  // While hidden, a webhook preserves the cached icon and defers refreshing only that branch until visible again.
  visible("hidden"); await flushPromises()
  fake.emit({ type: "githubPullRequestChanged", owner: "acme", repo: "app", headOwner: "ada", branch: "other" })
  await flushPromises()
  expect(githubPullRequest).not.toHaveBeenCalled()
  expect(store.forSession("m1", "31")[0]?.number).toBe(78)
  githubPullRequest.mockResolvedValueOnce({ pullRequest: { ...pullRequest, number: 91, state: "draft" } })
  visible("visible"); await flushPromises()
  expect(githubPullRequest).toHaveBeenCalledExactlyOnceWith({ owner: "Acme", repo: "App", headOwner: "Ada", branch: "other" })
  expect(store.forSession("m1", "31")[0]?.number).toBe(91)

  // Reconnecting after an offline gap reconciles observed branches.
  githubPullRequest.mockClear()
  fake.emit({ type: "connection", connected: true })
  await flushPromises()
  expect(githubPullRequest).toHaveBeenCalledTimes(2)
})

test("preserves cached PR status across rate-limit and transient failures until 403 or deauthorization", async () => {
  const { store, githubSettings, githubPullRequest } = await setup()
  vi.useFakeTimers()
  store.observe("m1", "30"); await flushPromises()
  expect(store.forSession("m1", "30")[0]?.number).toBe(78)

  const failure = (status: number) => new CentralRequestError("GitHub error", requestDiagnostics(undefined, {
    method: "GET", path: "/api/integrations/github/pull-request", elapsedMs: 12, kind: "http", phase: "response_body", status,
  }))
  githubPullRequest.mockRejectedValueOnce(failure(502))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(store.forSession("m1", "30")[0]?.number).toBe(78)
  githubSettings.mockRejectedValueOnce(new Error("Offline"))
  await vi.advanceTimersByTimeAsync(120_000)
  expect(store.forSession("m1", "30")[0]?.number).toBe(78)

  githubPullRequest.mockRejectedValueOnce(failure(403))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(store.forSession("m1", "30")).toEqual([])
  githubPullRequest.mockResolvedValueOnce({ pullRequest })
  await vi.advanceTimersByTimeAsync(15 * 60_000)
  expect(store.forSession("m1", "30")[0]?.number).toBe(78)
  githubSettings.mockResolvedValueOnce({ ...settings, authorized: false, actAsYou: false })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(store.forSession("m1", "30")).toEqual([])
})
