import { flushPromises, mount } from "@vue/test-utils"
import { expect, type Mock, vi } from "vitest"
import { defineComponent, ref } from "vue"
import { useConversationHistory } from "../composables/useConversationHistory.ts"
import type { useAgentSessionsStore } from "../stores/agent-sessions.ts"

export interface ReaderStep {
  op: string
  receipt: string
  refreshes: number
  owner: string
  view: string
  error: boolean
}

// 31 owns an uncertain submission. 30 owns the paged, nine-turn transcript.
// Pause only the wire replies and page preparation, not the publish decision.
export async function replayReader(steps: ReaderStep[], store: ReturnType<typeof useAgentSessionsStore>, call: Mock) {
  const peer = call.getMockImplementation()!
  const receipt = Promise.withResolvers<string>()
  const subscribed = Promise.withResolvers<void>()
  await store.open("31")
  let refreshes = 0
  call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/session/subscribe") {
      if (params.sessionId === "30") await subscribed.promise
      else refreshes++
    }
    if (method === "_deskfleet/input/submit") throw new Error("Lost reply")
    if (method === "_deskfleet/command/get") return { status: await receipt.promise, result: { sessionId: "31" } }
    return peer(method, params)
  })
  store.drafts["31"] = "send once"
  await expect(store.submit("31", "send once", "backlog")).rejects.toThrow("Lost reply")
  const [id] = Object.keys(store.operations)
  const check = store.checkOperation(id!).then(() => "confirmed", reason => reason.message)
  await flushPromises()

  let opening: Promise<void> | undefined
  let lookup: Promise<boolean> | undefined
  let prepare: (() => Promise<void>) | undefined
  const root = document.createElement("div")
  Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { value: 1200 } })
  let history!: ReturnType<typeof useConversationHistory>
  const wrapper = mount(defineComponent({
    setup() {
      history = useConversationHistory(() => store.views["30"] && {
        view: store.views["30"], store,
        prepare: async () => {
          const pause = prepare
          prepare = undefined
          await pause?.()
        },
      }, ref(root), ref(false))
      return () => null
    },
  }))
  let pending: PromiseWithResolvers<void> | undefined
  try {
    for (const step of steps) {
      switch (step.op) {
        case "leave":
          store.releaseHistory("31")
          break
        case "switch":
          opening = store.open("30")
          break
        case "subscribe":
          subscribed.resolve()
          await opening
          break
        case "confirmed":
        case "rejected":
          receipt.resolve(step.op === "confirmed" ? "completed" : "rejected")
          expect(await check).toBe(step.op)
          break
        case "locate": {
          const started = Promise.withResolvers<void>()
          pending = Promise.withResolvers<void>()
          prepare = () => { started.resolve(); return pending!.promise }
          lookup = history.locate("input-0")
          await started.promise
          break
        }
        case "latest":
          await history.page("latest")
          break
        case "found":
        case "failed":
          if (step.op === "found") pending!.resolve()
          else pending!.reject(new Error("Lookup failed"))
          expect(await lookup).toBe(step.view === "first")
          break
        case "wheel":
          expect(history.edge("earlier", new WheelEvent("wheel", { deltaY: -100 }))).toBe(true)
          await flushPromises()
          await vi.waitFor(() => expect(store.views["30"]!.paging).toBe(false))
          break
        case "idle": break
        default: throw new Error(`Unknown reader transition ${step.op}`)
      }
      await flushPromises()
      expect(!!store.operations[id!]).toBe(step.receipt === "pending")
      expect(store.drafts["31"]).toBe(step.receipt === "confirmed" ? "" : "send once")
      expect(refreshes, step.op).toBe(step.refreshes)
      if (step.owner !== "B") continue
      const view = store.views["30"]!
      expect(view.loading, step.op).toBe(step.view === "loading")
      expect(!!view.pageError).toBe(step.error)
      expect(view.error).toBeNull()
      if (step.view === "loading") continue
      expect(view.snapshot?.session.id).toBe("30")
      expect(!!view.hasLater).toBe(step.view === "first")
      const seqs = view.events.map(event => Number(event.seq))
      const first = step.view === "tail" ? 13 : 1
      const last = step.view === "first" ? 4 : 18
      expect(seqs).toEqual(Array.from({ length: last - first + 1 }, (_, i) => first + i))
    }
  } finally {
    wrapper.unmount()
    pending?.resolve()
    receipt.resolve("completed")
    subscribed.resolve()
    await Promise.all([check, opening, lookup])
  }
}
