import { flushPromises } from "@vue/test-utils"
import { createPinia, disposePinia, type Pinia } from "pinia"
import { createApp } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { accountSessionKey, createAccountSession, type AccountSession } from "../composables/useAccountSession.ts"
import { fakeCentral } from "../test/central.ts"
import {
  LEGACY_SCOPE_STORAGE_KEY,
  PROMPT_SNIPPETS_STORAGE_KEY,
  promptSnippetsStoreKey,
  scopeStorageKey,
  usePromptSnippetsStore,
  type PromptSnippet,
  type PromptSnippetsSnapshot,
} from "./prompt-snippets.ts"

const pinias = new Set<Pinia>()
const accounts = new Set<AccountSession>()
const SCOPE = "https://fleet.example\u0000user-1"

beforeEach(() => localStorage.clear())
afterEach(() => {
  for (const p of pinias) disposePinia(p)
  pinias.clear()
  for (const a of accounts) a.dispose()
  accounts.clear()
  localStorage.clear()
  vi.restoreAllMocks()
})

function registerPinia(): Pinia {
  const p = createPinia()
  pinias.add(p)
  return p
}

async function mountStore(fake: ReturnType<typeof fakeCentral>, settle = true, existingPinia?: Pinia) {
  const session = createAccountSession(fake.central)
  accounts.add(session)
  await flushPromises()
  const pinia = existingPinia ?? registerPinia()
  const app = createApp({ render: () => null }).use(pinia).provide(accountSessionKey, session)
  const store = app.runWithContext(() => usePromptSnippetsStore(pinia))
  if (settle) await flushPromises()
  return { store, fake, central: fake.central, session, pinia }
}

async function setupAccount(remote: PromptSnippet[] = [], signedIn = true) {
  const fake = fakeCentral({ signedIn })
  fake.state.promptSnippets = remote.map(snippet => ({ ...snippet }))
  fake.state.promptSnippetsRevision = remote.length ? 3 : 0
  return mountStore(fake)
}

function fakeSecondUser() {
  const fake = fakeCentral({ signedIn: true })
  fake.central.status = vi.fn(async () => ({
    serverUrl: "https://fleet.example",
    siteAdmin: false,
    user: { id: "user-2", name: "Bob", email: "bob@example.test" },
  }))
  return fake
}

test("loads snippets from the signed-in account, sends expectedRevision on PUT, and isolates storage per scope", async () => {
  const remote: PromptSnippet[] = [{ id: "remote", command: "review", description: "Review", content: "Review the change." }]
  const { store, central } = await setupAccount(remote)
  expect(store.snippets).toEqual(remote)
  expect(store.syncState).toBe("synced")
  expect(central.promptSnippets).toHaveBeenCalledOnce()

  const created = store.create({ command: "/ship", description: "Release", content: "Prepare the release." })
  await flushPromises()
  expect(central.updatePromptSnippets).toHaveBeenLastCalledWith([...remote, created], 3)
  expect(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)).toBeNull()
  const scoped = JSON.parse(localStorage.getItem(scopeStorageKey(SCOPE))!)
  expect(scoped).toMatchObject({ revision: 4, dirty: false, snippets: [...remote, created] })
  expect(Object.keys(scoped.base)).toEqual(["remote", created.id])

  store.remove(created.id)
  await flushPromises()
  expect(central.updatePromptSnippets).toHaveBeenLastCalledWith(remote, 4)
  expect(store.syncState).toBe("synced")
})

test("first sign-in adopts cloud baseline without spurious conflicts on colliding local commands and migrates disjoint local snippets once", async () => {
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "local-review", command: "review", description: "Signed-out local copy", content: "Local draft" },
    { id: "local-audit", command: "audit", description: "", content: "Audit the change." },
  ]))
  const { store, central, fake } = await setupAccount([
    { id: "cloud-review", command: "review", description: "Account copy", content: "Cloud review prompt" },
  ])
  expect(store.conflicts).toEqual([])
  expect(store.syncState).toBe("synced")
  expect(store.snippets).toEqual([
    { id: "cloud-review", command: "review", description: "Account copy", content: "Cloud review prompt" },
    { id: "local-audit", command: "audit", description: "", content: "Audit the change." },
  ])
  expect(central.updatePromptSnippets).toHaveBeenCalledExactlyOnceWith(store.snippets, 3)
  expect(fake.state.promptSnippetsRevision).toBe(4)
  expect(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)).toBeNull()

  const second = await mountStore(fakeSecondUser())
  expect(second.store.snippets).toEqual([])
  expect(second.central.updatePromptSnippets).not.toHaveBeenCalled()
})

test("legacy array-only scoped cache adopts remote baseline on first revisioned pull without resurrecting deleted entries", async () => {
  localStorage.setItem(scopeStorageKey(SCOPE), JSON.stringify([
    { id: "review", command: "review", description: "Stale local cache", content: "Old cached text" },
    { id: "deleted-remotely", command: "old", description: "", content: "Removed on another device" },
  ]))
  const cloud: PromptSnippet[] = [{ id: "review", command: "review", description: "Updated", content: "Fresh cloud text" }]
  const { store, central } = await setupAccount(cloud)
  expect(store.conflicts).toEqual([])
  expect(store.syncState).toBe("synced")
  expect(store.snippets).toEqual(cloud)
  expect(central.updatePromptSnippets).not.toHaveBeenCalled()
})

test("auto-merges disjoint edits across devices on 409 Conflict and mid-pull offline edits without losing remote snippets", async () => {
  const rev1: PromptSnippet[] = [{ id: "review", command: "review", description: "Review", content: "Review the diff." }]
  localStorage.setItem(scopeStorageKey(SCOPE), JSON.stringify(rev1))

  let resolveInitialPull!: (snapshot: PromptSnippetsSnapshot) => void
  const fake = fakeCentral({ signedIn: true })
  fake.state.promptSnippets = [...rev1, { id: "ship", command: "ship", description: "Added on Device B", content: "Prepare release." }]
  fake.state.promptSnippetsRevision = 2
  const realGet = fake.central.promptSnippets
  fake.central.promptSnippets = vi.fn()
    .mockImplementationOnce(() => new Promise<PromptSnippetsSnapshot>(resolve => { resolveInitialPull = resolve }))
    .mockImplementation(realGet)

  const { store } = await mountStore(fake, false)
  const audit = store.create({ command: "audit", description: "Added on Device A", content: "Audit security." })
  resolveInitialPull({ snippets: fake.state.promptSnippets, revision: 2, updatedAt: "2026-12-30T00:00:00.000Z" })
  await flushPromises()

  expect(store.syncState).toBe("synced")
  expect(store.conflicts).toEqual([])
  expect(fake.state.promptSnippetsRevision).toBe(3)
  expect(fake.state.promptSnippets.map(s => s.command)).toEqual(["review", "ship", "audit"])

  fake.state.promptSnippets = [...fake.state.promptSnippets, { id: "triage", command: "triage", description: "", content: "Triage issues." }]
  fake.state.promptSnippetsRevision = 4
  store.update(audit.id, { command: "audit", description: "Updated on Device A", content: "Audit carefully." })
  await flushPromises()

  expect(store.syncState).toBe("synced")
  expect(store.conflicts).toEqual([])
  expect(fake.state.promptSnippetsRevision).toBe(5)
  expect(fake.state.promptSnippets.map(s => s.command)).toEqual(["review", "ship", "audit", "triage"])
  expect(fake.state.promptSnippets.find(s => s.id === audit.id)?.content).toBe("Audit carefully.")
})

test("unresolved conflict on snippet A never blocks syncing unrelated snippets B and C, and resolves via card or direct edit", async () => {
  const { store, fake } = await setupAccount([
    { id: "review", command: "review", description: "", content: "Original v1" },
    { id: "notes", command: "notes", description: "", content: "Notes v1" },
  ])
  fake.state.promptSnippets = [
    { id: "review", command: "review", description: "Remote note", content: "Remote v2" },
    { id: "notes", command: "notes", description: "", content: "Notes v1" },
    { id: "deploy", command: "deploy", description: "", content: "Deploy v1" },
  ]
  fake.state.promptSnippetsRevision = 4

  let unblockFirstPut!: () => void
  const realPut = fake.central.updatePromptSnippets
  fake.central.updatePromptSnippets = vi.fn()
    .mockImplementationOnce(async (snippets, expectedRevision) => {
      await new Promise<void>(resolve => { unblockFirstPut = resolve })
      return realPut(snippets, expectedRevision)
    })
    .mockImplementation(realPut)

  store.update("review", { command: "review", description: "Local note", content: "Local v2" })
  store.update("notes", { command: "notes", description: "Updated notes", content: "Notes v2" })
  unblockFirstPut()
  await flushPromises()

  expect(store.syncState).toBe("conflict")
  expect(store.conflicts).toHaveLength(1)
  expect(fake.state.promptSnippetsRevision).toBe(5)
  expect(fake.state.promptSnippets.find(s => s.id === "review")?.content).toBe("Remote v2")
  expect(fake.state.promptSnippets.find(s => s.id === "notes")?.content).toBe("Notes v2")

  const triage = store.create({ command: "triage", content: "Triage incoming bugs." })
  await flushPromises()
  expect(fake.state.promptSnippetsRevision).toBe(6)
  expect(fake.state.promptSnippets.find(s => s.id === triage.id)?.content).toBe("Triage incoming bugs.")
  expect(store.syncState).toBe("conflict")

  store.resolveConflict("review", "remote")
  await flushPromises()
  expect(store.conflicts).toEqual([])
  expect(store.syncState).toBe("synced")
  expect(store.snippets.find(s => s.id === "review")?.content).toBe("Remote v2")
  expect(fake.state.promptSnippetsRevision).toBe(6)

  // Same-command collision (`ship` vs `SHIP`): renaming local `ship` -> `my-ship` clears conflict and preserves both
  fake.state.promptSnippets = [...fake.state.promptSnippets, { id: "remote-ship", command: "SHIP", description: "", content: "Remote ship" }]
  fake.state.promptSnippetsRevision = 7
  const localShip = store.create({ command: "ship", description: "", content: "Local ship" })
  await flushPromises()
  expect(store.syncState).toBe("conflict")
  store.update(localShip.id, { command: "my-ship", description: "", content: "Local ship renamed" })
  await flushPromises()
  expect(store.conflicts).toEqual([])
  expect(store.syncState).toBe("synced")
  expect(fake.state.promptSnippetsRevision).toBe(8)
  expect(fake.state.promptSnippets.find(s => s.id === "remote-ship")?.content).toBe("Remote ship")
  expect(fake.state.promptSnippets.find(s => s.id === localShip.id)?.command).toBe("my-ship")

  // Offline rename of `review` -> `audit` + new `/review` snippet vs remote edit of `review` preserves both local snippets
  fake.state.promptSnippets = fake.state.promptSnippets.map(s => (s.id === "review" ? { ...s, content: "Remote v3" } : s))
  fake.state.promptSnippetsRevision = 9
  let unblockRenamePut!: () => void
  fake.central.updatePromptSnippets = vi.fn()
    .mockImplementationOnce(async (snippets, expectedRevision) => {
      await new Promise<void>(resolve => { unblockRenamePut = resolve })
      return realPut(snippets, expectedRevision)
    })
    .mockImplementation(realPut)

  store.update("review", { command: "audit", description: "Renamed", content: "Local renamed audit" })
  const replacementReview = store.create({ command: "review", description: "New review", content: "Fresh local review" })
  unblockRenamePut()
  await flushPromises()

  expect(store.syncState).toBe("conflict")
  expect(store.conflicts.map(c => c.id)).toEqual(["review", replacementReview.id])
  // Direct `update()` on `replacementReview` (`/review`) does NOT auto-promote `review` (`/audit`) or silently wipe `"Remote v3"`;
  // it exposes `"Remote v3"` as `replacementReview`'s remote counterpart, and resolving each conflict explicitly preserves both!
  store.update(replacementReview.id, { command: "review", description: "Edited directly", content: "Directly updated local review" })
  await flushPromises()
  expect(store.conflicts.map(c => [c.id, c.remote?.content])).toEqual([
    ["review", "Remote v3"],
    [replacementReview.id, "Remote v3"],
  ])
  expect(fake.state.promptSnippets.find(s => s.id === "review")?.content).toBe("Remote v3")

  store.resolveConflict(replacementReview.id, "local")
  await flushPromises()
  // `replacementReview` replaced `"Remote v3"`, while `review`'s `/audit` candidate remains preserved (`remote: null`) until confirmed!
  expect(store.conflicts).toEqual([
    { id: "review", local: { id: "review", command: "audit", description: "Renamed", content: "Local renamed audit" }, remote: null },
  ])
  store.resolveConflict("review", "local")
  await flushPromises()
  expect(store.conflicts).toEqual([])
  expect(store.syncState).toBe("synced")
  expect(fake.state.promptSnippets.find(s => s.id === "review")).toMatchObject({ command: "audit", content: "Local renamed audit" })
  expect(fake.state.promptSnippets.find(s => s.id === replacementReview.id)).toMatchObject({ command: "review", content: "Directly updated local review" })
})

test("local rename onto a remote command preserves both server items without phantom Removed cards across remote, rename, remove, and local resolutions", async () => {
  for (const mode of ["remote", "rename", "remove", "local"] as const) {
    localStorage.clear()
    const baseItem: PromptSnippet = { id: "s1", command: "summary", description: "", content: "Summary v1" }
    const { store, fake } = await setupAccount([baseItem])

    // Remote leaves `s1` unchanged (`rFp === bFp`) and adds `s2` (`/digest`) at revision 4!
    const remoteDigest: PromptSnippet = { id: "s2", command: "digest", description: "", content: "Remote digest" }
    fake.state.promptSnippets = [baseItem, remoteDigest]
    fake.state.promptSnippetsRevision = 4

    store.update("s1", { command: "digest", description: "Local rename", content: "Local digest" })
    await flushPromises()

    // Only ONE conflict card (`s1`) appears — zero phantom `"Removed"` card for `s2`, and server stays untouched at revision 4!
    expect(store.syncState).toBe("conflict")
    expect(store.conflicts.map(c => c.id)).toEqual(["s1"])
    expect(fake.state.promptSnippetsRevision).toBe(4)
    expect(fake.state.promptSnippets).toEqual([baseItem, remoteDigest])
    expect(store.snippets.map(s => [s.id, s.command])).toEqual([["s1", "digest"]])

    if (mode === "remote") {
      store.resolveConflict("s1", "remote")
      await flushPromises()
      expect(store.conflicts).toEqual([])
      expect(store.syncState).toBe("synced")
      expect(fake.state.promptSnippetsRevision).toBe(4)
      expect(store.snippets).toEqual([baseItem, remoteDigest])
    } else if (mode === "rename") {
      store.update("s1", { command: "my-digest", description: "", content: "Renamed away" })
      await flushPromises()
      expect(store.conflicts).toEqual([])
      expect(store.syncState).toBe("synced")
      expect(fake.state.promptSnippetsRevision).toBe(5)
      expect(store.snippets.map(s => [s.id, s.command])).toEqual([["s1", "my-digest"], ["s2", "digest"]])
      expect(fake.state.promptSnippets.map(s => [s.id, s.command])).toEqual([["s1", "my-digest"], ["s2", "digest"]])
    } else if (mode === "remove") {
      store.remove("s1")
      await flushPromises()
      expect(store.conflicts).toEqual([])
      expect(store.syncState).toBe("synced")
      expect(fake.state.promptSnippetsRevision).toBe(5)
      expect(store.snippets).toEqual([remoteDigest])
      expect(fake.state.promptSnippets).toEqual([remoteDigest])
    } else {
      // Step 1: Clicking "Keep mine" on `s1` (`/summary -> /digest`) frees `/summary` on the server WITHOUT wiping unseen `s2` (`/digest`),
      // and transitions the card to `s1` ("Local digest") vs `s2` ("Remote digest")!
      store.resolveConflict("s1", "local")
      await flushPromises()
      expect(store.syncState).toBe("conflict")
      expect(store.conflicts).toEqual([
        {
          id: "s1",
          local: { id: "s1", command: "digest", description: "Local rename", content: "Local digest" },
          remote: remoteDigest,
        },
      ])
      expect(fake.state.promptSnippetsRevision).toBe(5)
      expect(fake.state.promptSnippets).toEqual([remoteDigest])

      // Step 2: Confirming "Keep mine" after seeing `s2` ("Remote digest") replaces `s2` with `s1` ("Local digest")!
      store.resolveConflict("s1", "local")
      await flushPromises()
      expect(store.conflicts).toEqual([])
      expect(store.syncState).toBe("synced")
      expect(fake.state.promptSnippetsRevision).toBe(6)
      expect(store.snippets.map(s => [s.id, s.command, s.content])).toEqual([["s1", "digest", "Local digest"]])
      expect(fake.state.promptSnippets.map(s => [s.id, s.command, s.content])).toEqual([["s1", "digest", "Local digest"]])
    }
  }
})

test("sibling windows passively adopt StorageEvents without duplicate PUT storms", async () => {
  const scopeKey = scopeStorageKey(SCOPE)
  const remote: PromptSnippet[] = [{ id: "one", command: "review", description: "", content: "Review it." }]

  let resolveWindowBPull!: (snapshot: PromptSnippetsSnapshot) => void
  const fakeB = fakeCentral({ signedIn: true })
  fakeB.state.promptSnippets = [...remote]
  fakeB.state.promptSnippetsRevision = 3
  fakeB.central.promptSnippets = vi.fn()
    .mockImplementationOnce(() => new Promise<PromptSnippetsSnapshot>(resolve => { resolveWindowBPull = resolve }))
    .mockImplementation(async () => ({ snippets: fakeB.state.promptSnippets, revision: fakeB.state.promptSnippetsRevision, updatedAt: "now" }))
  const { store: storeB } = await mountStore(fakeB, false)

  const { store: storeA, fake: fakeA } = await setupAccount(remote)
  const pulledRaw = localStorage.getItem(scopeKey)!
  window.dispatchEvent(new StorageEvent("storage", { key: scopeKey, newValue: pulledRaw, storageArea: localStorage }))
  resolveWindowBPull({ snippets: remote, revision: 3, updatedAt: "now" })
  await flushPromises()
  expect(storeB.snippets).toEqual(remote)
  expect(storeB.syncState).toBe("synced")
  expect(fakeB.central.updatePromptSnippets).not.toHaveBeenCalled()

  const added = storeA.create({ command: "ship", content: "Ship it." })
  await flushPromises()
  const syncedRaw = localStorage.getItem(scopeKey)!
  window.dispatchEvent(new StorageEvent("storage", { key: scopeKey, oldValue: pulledRaw, newValue: syncedRaw, storageArea: localStorage }))
  expect(storeB.snippets).toEqual([...remote, added])
  expect(storeB.syncState).toBe("synced")
  expect(fakeB.central.updatePromptSnippets).not.toHaveBeenCalled()

  fakeA.central.updatePromptSnippets = vi.fn(async () => { throw new Error("Offline") })
  const offlineDraft = storeA.create({ command: "notes", content: "Offline draft" })
  await flushPromises()
  expect(storeA.syncState).toBe("error")
  const failedRaw = localStorage.getItem(scopeKey)!
  window.dispatchEvent(new StorageEvent("storage", { key: scopeKey, oldValue: syncedRaw, newValue: failedRaw, storageArea: localStorage }))
  expect(storeB.snippets).toEqual([...remote, added, offlineDraft])
  expect(storeB.syncState).toBe("error")
  expect(fakeB.central.updatePromptSnippets).not.toHaveBeenCalled()
})

test("surfaces syncState = error honestly without -local renaming when a pre-existing local snippet exceeds 100 KB, and syncs once trimmed", async () => {
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "big", command: "notes", description: "Legacy oversized draft", content: "测".repeat(40_000) },
  ]))
  const fake = fakeCentral({ signedIn: true })
  fake.state.promptSnippets = [{ id: "cloud-1", command: "review", description: "", content: "Cloud review prompt" }]
  fake.state.promptSnippetsRevision = 2

  const sharedPinia = registerPinia()
  const earlyStore = usePromptSnippetsStore(sharedPinia)
  expect(earlyStore.syncState).toBe("local")

  const { store } = await mountStore(fake, true, sharedPinia)
  expect(store).toBe(earlyStore)
  expect(store.syncState).toBe("error")
  expect(store.snippets.map(s => s.command)).toEqual(["review", "notes"])
  expect(fake.central.updatePromptSnippets).not.toHaveBeenCalled()

  store.update("big", { command: "notes", description: "Trimmed", content: "Concise meeting summary prompt." })
  await flushPromises()
  expect(store.syncState).toBe("synced")
  expect(fake.state.promptSnippetsRevision).toBe(3)
  expect(fake.state.promptSnippets.map(s => s.command)).toEqual(["review", "notes"])
})

test("upgrading from legacy mirrored account storage clears the mirror so signing out or switching accounts never leaks snippets", async () => {
  const adaSnippets: PromptSnippet[] = [{ id: "ada-secret", command: "secret", description: "Ada only", content: "Private prompt" }]
  localStorage.setItem(scopeStorageKey(SCOPE), JSON.stringify(adaSnippets))
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify(adaSnippets))
  localStorage.setItem(LEGACY_SCOPE_STORAGE_KEY, SCOPE)

  const { store, fake, session } = await setupAccount(adaSnippets)
  expect(store.snippets).toEqual(adaSnippets)
  expect(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)).toBeNull()
  expect(localStorage.getItem(LEGACY_SCOPE_STORAGE_KEY)).toBeNull()

  fake.state.signedIn = false
  await session.reload()
  await flushPromises()
  expect(store.syncState).toBe("local")
  expect(store.snippets).toEqual([])

  const bob = await mountStore(fakeSecondUser())
  expect(bob.store.snippets).toEqual([])
  expect(bob.central.updatePromptSnippets).not.toHaveBeenCalled()
})

test("preserves pre-sign-in local snippets across an offline initial pull failure and reload until first sync completes", async () => {
  const preSignIn: PromptSnippet[] = [{ id: "offline-local", command: "audit", description: "", content: "Created before signing in" }]
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify(preSignIn))

  const offlineFake = fakeCentral({ signedIn: true })
  offlineFake.central.promptSnippets = vi.fn(async () => { throw new Error("Offline during first pull") })
  const { store: offlineStore } = await mountStore(offlineFake)
  expect(offlineStore.syncState).toBe("error")
  expect(offlineStore.snippets).toEqual(preSignIn)
  expect(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)).not.toBeNull()
  expect(localStorage.getItem(scopeStorageKey(SCOPE))).toBeNull()

  const { store, central } = await setupAccount([{ id: "cloud-1", command: "review", description: "", content: "Cloud review" }])
  expect(store.syncState).toBe("synced")
  expect(store.snippets.map(s => s.command)).toEqual(["review", "audit"])
  expect(central.updatePromptSnippets).toHaveBeenCalledOnce()
  expect(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)).toBeNull()
})

test("reuses one shared store across isolated machine Pinia instances and keeps account watcher alive after child caller unmount", async () => {
  const fake = fakeCentral({ signedIn: true })
  fake.state.promptSnippets = [{ id: "shared-1", command: "review", description: "", content: "Shared review" }]
  fake.state.promptSnippetsRevision = 3
  const session = createAccountSession(fake.central)
  accounts.add(session)
  await flushPromises()

  const rootPinia = registerPinia()
  const rootStore = usePromptSnippetsStore(rootPinia)
  // Attach via a short-lived child Vue app that immediately unmounts (Minor 3 regression check)
  const transientRoot = document.createElement("div")
  const transientChild = createApp({
    setup() {
      usePromptSnippetsStore()
      return () => null
    },
  }).provide(accountSessionKey, session).provide(promptSnippetsStoreKey, rootStore).use(registerPinia())
  transientChild.mount(transientRoot)
  await flushPromises()
  transientChild.unmount()

  const machineAppA = createApp({ render: () => null }).provide(accountSessionKey, session).provide(promptSnippetsStoreKey, rootStore).use(registerPinia())
  const machineAppB = createApp({ render: () => null }).provide(accountSessionKey, session).provide(promptSnippetsStoreKey, rootStore).use(registerPinia())

  const storeInA = machineAppA.runWithContext(() => usePromptSnippetsStore())
  const storeInB = machineAppB.runWithContext(() => usePromptSnippetsStore())
  expect(storeInA).toBe(rootStore)
  expect(storeInB).toBe(rootStore)

  storeInA.create({ command: "ship", content: "Created in Machine A" })
  await flushPromises()
  expect(storeInB.snippets.map(s => s.command)).toEqual(["review", "ship"])

  // Signing out after the transient child unmounted still triggers the Pinia-scoped account watcher!
  fake.state.signedIn = false
  await session.reload()
  await flushPromises()
  expect(rootStore.syncState).toBe("local")
  expect(rootStore.snippets).toEqual([])
})
