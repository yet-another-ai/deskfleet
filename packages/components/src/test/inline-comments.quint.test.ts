import { getHost } from "@deskfleet/client/platform"
import type { HostApi } from "@deskfleet/client/desktop-api"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test } from "vitest"
import { createApp, ref } from "vue"
import { quintTraces } from "../../../../scripts/quint-traces.ts"
import { accountSessionKey } from "../composables/account-session-context.ts"
import type { AccountSession } from "../composables/useAccountSession.ts"
import { platformClientKey } from "../composables/usePlatformClient.ts"
import { commentThreadsToBlocks } from "../services/inline-comments.ts"
import { useInlineCommentsStore } from "../stores/inline-comments.ts"

const owner = { serverUrl: "https://example.test", userId: "user", teamId: "team", machineId: "a", local: false }
const stores = new Set<ReturnType<typeof createPinia>>()

function open(overrides: Partial<typeof owner> = {}) {
  const { serverUrl, userId, teamId, machineId, local } = { ...owner, ...overrides }
  const session = { account: ref({ serverUrl, user: { id: userId } }), teamId: ref(teamId) } as AccountSession
  return mountStore({ ...getHost(), target: { id: machineId, teamId, local } }, session)
}

function mountStore(host: HostApi, session?: AccountSession) {
  const pinia = createPinia()
  stores.add(pinia)
  const app = createApp({ render: () => null }).provide(platformClientKey, host)
  if (session) app.provide(accountSessionKey, session)
  app.use(pinia)
  const store = useInlineCommentsStore(pinia)
  const pending = () => store.pendingThreads("1")
  return {
    pending,
    edit(body: string) {
      const current = pending()[0]
      if (current) store.saveDraftBody("1", current.id, body)
      else store.createThread({
        sessionId: "1", body, label: "note", uri: "deskfleet://comment/note", quote: "private source",
        anchor: { kind: "lines", targetKey: "note", startIndex: 1, endIndex: 1 },
      })
    },
    submit() { store.markSubmitted("1", pending().map(thread => thread.id)) },
    close() { disposePinia(pinia); stores.delete(pinia) },
  }
}

afterEach(() => {
  for (const pinia of stores) disposePinia(pinia)
  stores.clear()
  localStorage.clear()
})

test("drafts and outgoing resources require the same server, user, Team and Machine across transports", () => {
  const first = open()
  first.edit("private note")
  const legacy = JSON.stringify({ "1": first.pending() })
  localStorage.setItem("deskfleet.inline-comments", legacy)
  first.close()
  for (const other of [
    { serverUrl: "https://elsewhere.test" }, { userId: "other" }, { teamId: "other" }, { machineId: "b" },
  ]) {
    const second = open(other)
    expect(commentThreadsToBlocks(second.pending())).toEqual([])
    second.edit("different note")
    second.close()
  }
  const restored = open({ local: true })
  expect(restored.pending().map(thread => thread.messages[0]?.body)).toEqual(["private note"])
  restored.submit()
  expect(open().pending()).toEqual([])
  expect(localStorage.getItem("deskfleet.inline-comments")).toBe(legacy)
  expect(open({ teamId: "other" }).pending()[0]?.messages[0]?.body).toBe("different note")
})

test("a selected local desktop target restores only its own drafts without an account", () => {
  const host = getHost()
  const target = { id: "a", local: true }
  const plain = mountStore(host)
  plain.edit("default local")
  plain.close()
  const selected = mountStore({ ...host, target })
  expect(selected.pending()).toEqual([])
  selected.edit("selected local")
  selected.close()
  expect(mountStore({ ...host, target }).pending()[0]?.messages[0]?.body).toBe("selected local")
  expect(mountStore(host).pending()[0]?.messages[0]?.body).toBe("default local")
  expect(mountStore({ ...host, target: { ...target, id: "b" } }).pending()).toEqual([])
  expect(open({ local: true }).pending()).toEqual([])
  for (const unowned of [
    { ...host, target: { ...target, local: false } },
    { ...host, target: { ...target, teamId: "team" } },
    { ...host, target, central: {} as HostApi["central"] },
  ]) {
    const store = mountStore(unowned)
    expect(store.pending()).toEqual([])
    store.edit("memory only")
    store.close()
    expect(mountStore(unowned).pending()).toEqual([])
  }
})

test("an incomplete account can edit in memory without reading or writing the local desktop's drafts", () => {
  const incomplete = open({ userId: "" })
  incomplete.edit("private")
  expect(incomplete.pending()).toHaveLength(1)
  expect(localStorage.length).toBe(0)
  expect(open({ userId: "" }).pending()).toEqual([])
})

type Step = { op: string; owner: "a" | "b"; visible: string; a: string; b: string }
function snapshot() {
  const entries = new Map<string, string>()
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)!
    entries.set(key, localStorage.getItem(key)!)
  }
  return entries
}

for (const { file, steps } of quintTraces<Step>("client_inline_comments")) {
  function replay(mount: (id: string) => ReturnType<typeof mountStore>) {
    let active = mount("a")
    expect(active.pending()).toEqual([])
    let event: StorageEvent | undefined
    for (const step of steps) {
      switch (step.op) {
        case "switch":
        case "reload":
          active.close()
          active = mount(step.owner)
          break
        case "edit": active.edit(`local-${step.owner}`); break
        case "submit": active.submit(); break
        case "peer": {
          const before = snapshot()
          const peer = mount(step.owner)
          if (peer.pending().length) peer.submit()
          else peer.edit(step.owner)
          peer.close()
          const after = snapshot()
          const keys = [...new Set([...before.keys(), ...after.keys()])].filter(key => before.get(key) !== after.get(key))
          expect(keys).toHaveLength(1)
          const key = keys[0]!
          event = new StorageEvent("storage", { key, oldValue: before.get(key) ?? null, newValue: after.get(key) ?? null })
          break
        }
        case "deliver":
          window.dispatchEvent(event!)
          event = undefined
          break
        default: throw new Error(step.op)
      }
      expect(active.pending().map(thread => thread.messages[0]?.body)).toEqual(step.visible ? [step.visible] : [])
      for (const machineId of ["a", "b"] as const) {
        const restored = mount(machineId)
        expect(restored.pending().map(thread => thread.messages[0]?.body)).toEqual(step[machineId] ? [step[machineId]] : [])
        restored.close()
      }
    }
    active.close()
  }
  test(`Quint inline comments ${file}`, () => {
    // Reuse the same storage and Machine IDs across account and local-only mounts.
    replay(machineId => open({ machineId }))
    replay(id => mountStore({ ...getHost(), target: { id, local: true } }))
  })
}
