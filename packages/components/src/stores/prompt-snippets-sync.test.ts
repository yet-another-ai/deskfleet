import { flushPromises } from "@vue/test-utils"
import { createPinia, disposePinia, type Pinia } from "pinia"
import { createApp } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { accountSessionKey, createAccountSession, type AccountSession } from "../composables/useAccountSession.ts"
import { fakeCentral } from "../test/central.ts"
import {
  PROMPT_SNIPPETS_STORAGE_KEY,
  usePromptSnippetsStore,
  type PromptSnippet,
} from "./prompt-snippets.ts"

let pinia: Pinia | undefined
let account: AccountSession | undefined

beforeEach(() => localStorage.clear())
afterEach(() => {
  if (pinia) disposePinia(pinia)
  pinia = undefined
  account?.dispose()
  account = undefined
  localStorage.clear()
  vi.restoreAllMocks()
})

async function setupAccount(remote: PromptSnippet[] = [], local = true) {
  const fake = fakeCentral({ signedIn: local })
  fake.central.promptSnippets = vi.fn(async () => ({
    snippets: remote.map(snippet => ({ ...snippet })),
    revision: remote.length ? 3 : 0,
    updatedAt: remote.length ? "2026-12-19T00:00:00.000Z" : null,
  }))
  fake.central.updatePromptSnippets = vi.fn(async snippets => {
    const next = snippets.map(snippet => ({ ...snippet }))
    return { snippets: next, revision: 4, updatedAt: "2026-12-19T00:00:05.000Z" }
  })
  account = createAccountSession(fake.central)
  await flushPromises()
  pinia = createPinia()
  const app = createApp({}).use(pinia).provide(accountSessionKey, account)
  const store = app.runWithContext(() => usePromptSnippetsStore(pinia))
  await flushPromises()
  return { store, fake, central: fake.central }
}

test("loads snippets from the signed-in account and uploads later edits", async () => {
  const remote: PromptSnippet[] = [
    { id: "remote", command: "review", description: "Review", content: "Review the change." },
  ]
  const { store, central } = await setupAccount(remote)
  expect(store.snippets).toEqual(remote)
  expect(store.syncState).toBe("synced")
  expect(central.promptSnippets).toHaveBeenCalledOnce()

  const created = store.create({ command: "/ship", description: "Release", content: "Prepare the release." })
  await flushPromises()
  expect(central.updatePromptSnippets).toHaveBeenLastCalledWith([...remote, created])
  expect(JSON.parse(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)!)).toEqual([...remote, created])

  store.remove(created.id)
  await flushPromises()
  expect(central.updatePromptSnippets).toHaveBeenLastCalledWith(remote)
  expect(store.syncState).toBe("synced")
})

test("migrates existing device-local snippets when the account has no cloud copy", async () => {
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "local", command: "audit", description: "", content: "Audit the change." },
  ]))
  const { store, central } = await setupAccount([])
  expect(store.snippets).toEqual([
    { id: "local", command: "audit", description: "", content: "Audit the change." },
  ])
  expect(central.updatePromptSnippets).toHaveBeenCalledExactlyOnceWith(store.snippets)
  expect(store.syncState).toBe("synced")
})

test("keeps snippets local while signed out and exposes retry after a sync failure", async () => {
  const fake = fakeCentral({ signedIn: true })
  fake.central.updatePromptSnippets = vi.fn(async () => { throw new Error("Network unavailable") })
  account = createAccountSession(fake.central)
  await flushPromises()
  pinia = createPinia()
  const app = createApp({}).use(pinia).provide(accountSessionKey, account)
  const store = app.runWithContext(() => usePromptSnippetsStore(pinia))
  await flushPromises()
  store.create({ command: "review", content: "Review the change." })
  await flushPromises()
  expect(store.syncState).toBe("error")
  expect(store.snippets).toHaveLength(1)
  const saved = store.snippets[0]!
  fake.central.updatePromptSnippets = vi.fn(async () => ({ snippets: [saved], revision: 1, updatedAt: "now" }))
  store.retrySync()
  await flushPromises()
  expect(store.syncState).toBe("synced")
})
