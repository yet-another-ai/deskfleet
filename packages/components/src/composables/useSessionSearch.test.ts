import { flushPromises, mount } from "@vue/test-utils"
import { defineComponent, h, inject, ref, shallowRef } from "vue"
import { expect, test, vi } from "vitest"
import type { AgentEvent } from "@deskfleet/protocol/agent"
import { agentEvent, agentInput, agentSnapshot } from "../test/agent.ts"
import type { TranscriptEntry } from "../services/agent-conversation.ts"
import type { SessionSearchHistory } from "../services/session-search.ts"
import { sessionSearchKey, useSessionSearch } from "./useSessionSearch.ts"

function setup(scan: SessionSearchHistory["scan"]) {
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "3"
  const revision = ref(0)
  const paged = ref(true)
  const transcript = shallowRef<TranscriptEntry[]>([])
  const Transcript = defineComponent({
    setup() {
      inject(sessionSearchKey)!.registerTranscript(transcript)
      return () => null
    },
  })
  const revealMatch = vi.fn(async () => { ++revision.value; return true })
  const pane = ref<HTMLElement | null>(null)
  let search!: ReturnType<typeof useSessionSearch>
  const view = mount(defineComponent({
    setup() {
      search = useSessionSearch({
        pane, content: pane, scroller: ref(), readingId: () => "session", revision: () => revision.value,
        loading: () => false, disabled: () => false, onBeforeNavigate() {}, expandDisclosure() {}, focusSearchInput() {},
        history: () => paged.value ? { snapshot, scan } : undefined, revealMatch,
      })
      return () => h("div", { ref: pane }, [h(Transcript)])
    },
  }))
  return { view, search, revealMatch, paged, transcript }
}

const input = agentEvent(1, "input", agentInput({ state: "delivered", content: [{ type: "text", text: "needle" }] }))
const chunk = (seq: number, text: string) => agentEvent(seq, "acp", {
  sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
} as AgentEvent["payload"])

test("pages through full-history hits without retaining page text or restarting the scan on navigation", async () => {
  const scan = vi.fn<SessionSearchHistory["scan"]>(async visit => {
    if (visit([input])) visit([chunk(2, "nee"), chunk(3, "dle")])
  })
  const { view, search, revealMatch } = setup(scan)
  try {
    search.openSearch("needle")
    await flushPromises()
    expect(search.result.value.matches.map(match => [match.index, match.seq, match.entryId, match.text])).toEqual([
      [0, "1", "input-40", undefined], [1, "2", "message-2", undefined],
    ])
    expect(search.markers.value).toHaveLength(2)
    expect(revealMatch).toHaveBeenCalledWith(expect.objectContaining({ seq: "1" }), expect.any(Function))
    search.next()
    await flushPromises()
    expect(revealMatch).toHaveBeenLastCalledWith(expect.objectContaining({ seq: "2", rowId: "response-message-2" }), expect.any(Function))
    expect(scan).toHaveBeenCalledTimes(1)
  } finally { view.unmount() }
})

test.each(["during", "after"])("loading the last page %s a scan switches search to the live transcript", async timing => {
  const delayed = Promise.withResolvers<void>()
  const scan = vi.fn<SessionSearchHistory["scan"]>(async visit => {
    if (timing === "during") await delayed.promise
    visit([input])
  })
  const { view, search, paged, transcript, revealMatch } = setup(scan)
  const row = (id: string): TranscriptEntry => ({
    id: `input-${id}`, kind: "input", input: agentInput({ id, content: [{ type: "text", text: "needle" }] }),
  })
  try {
    search.openSearch("needle")
    await flushPromises()
    expect(search.pending.value).toBe(timing === "during")
    transcript.value = [row("40")]
    paged.value = false
    await flushPromises()
    expect(search.pending.value).toBe(false)
    if (timing === "during") expect(scan.mock.calls[0]![1]()).toBe(false)
    transcript.value = [...transcript.value, row("41")]
    delayed.resolve()
    await flushPromises()
    expect(search.result.value.matches.map(match => match.entryId)).toEqual(["input-40", "input-41"])
    expect(scan).toHaveBeenCalledOnce()
    expect(revealMatch).toHaveBeenCalledTimes(timing === "after" ? 1 : 0)
  } finally { view.unmount() }
})

test("abandons a superseded search and distinguishes interrupted history from no matches", async () => {
  const delayed = Promise.withResolvers<void>()
  const stale = vi.fn()
  const { view, search, revealMatch } = setup(vi.fn<SessionSearchHistory["scan"]>()
    .mockImplementationOnce(async (visit, active) => {
      await delayed.promise
      stale(active(), visit([input]))
    })
    .mockRejectedValueOnce(new Error("Disconnected")))
  try {
    search.openSearch("needle")
    expect(search.pending.value).toBe(true)
    search.query.value = "other"
    search.next()
    delayed.resolve()
    await flushPromises()
    expect(stale).toHaveBeenCalledWith(false, false)
    expect(revealMatch).not.toHaveBeenCalled()
    expect(search.pending.value).toBe(false)
    expect(search.error.value).toBe(true)
    search.closeSearch()
    expect(search.error.value).toBe(false)
  } finally { view.unmount() }
})
