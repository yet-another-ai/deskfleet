<script setup lang="ts">
import { reactive, ref, shallowRef } from "vue"
import type { AgentEvent } from "@deskfleet/protocol/agent"
import AgentConversation from "../../src/components/session/AgentConversation.vue"
import SessionConversationPane from "../../src/components/session/SessionConversationPane.vue"
import type { ConversationHistory } from "../../src/composables/useConversationHistory.ts"
import { useAgentHistoryWindow } from "../../src/stores/agent-history-window.ts"
import { agentEvent, agentInput, agentSnapshot } from "../../src/test/agent.ts"

// A single join against a short tail isolates late Markdown measurements.
// The resident case isolates row remeasurement from paging. The longer
// paged case leaves room to scroll on both sides of each delayed read.
const { turns } = defineProps<{ turns: number }>()
const resident = turns === 0
const continuous = turns !== 6
const initialTurns = resident ? 20 : continuous ? 6 : 1
const total = turns + initialTurns
const statusHeight = ref(28)
function paragraphCount(turn: number) {
  if (resident) return turn === 12 ? 700 : 4
  if (continuous) return [12, 4, 1, 4][turn % 4]!
  return turn === 7 ? 18 : turn === 6 ? 200 : 4
}
const snapshot = agentSnapshot()
const events: AgentEvent[] = []
for (let n = 1; n <= total; n++) {
  const id = String(n)
  const input = agentInput({
    id, turnId: id, acceptedSeq: String(events.length + 1), state: "delivered", actualDelivery: "turn_start",
    content: [{ type: "text", text: `Review report ${n}.` }],
  })
  const turn = {
    id, initialInputId: id, sessionId: "30", dispatchCommandId: id, runGeneration: 1, state: "completed" as const,
    startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:01Z",
  }
  snapshot.inputs.push(input)
  snapshot.turns.push(turn)
  // The adjoining response exceeds Markdown's 128-block window. Its first
  // measurement is provisional even after Vue has committed the page.
  const sections = paragraphCount(n)
  const text = Array.from({ length: sections }, (_, i) => `Report ${n}, section ${i + 1}.`).join("\n\n")
  events.push({ ...agentEvent(events.length + 1, "input", input), turnId: id })
  events.push({ ...agentEvent(events.length + 1, "acp", { sessionId: "provider", update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text },
  } }), turnId: id })
  events.push({ ...agentEvent(events.length + 1, "turn", turn), turnId: id })
}
const end = snapshot.session.lastEventSeq = events.at(-1)!.seq
const tail = events.slice(-initialTurns * 3)
const view = reactive({
  snapshot, events: tail, historyAfter: String(events.length - tail.length),
  hasEarlier: !resident, hasLater: false, historySeq: end, snapshotSeq: end, loading: false, error: null,
})
const frame = () => new Promise<void>(done => requestAnimationFrame(() => done()))
const retained = "input-7"
let joinTop: number | undefined
let reads = 0
// Only the wire read and live journal are local. Exercise the real page
// selection, anchor checks and evictions through the 24-turn reader limit.
const store = useAgentHistoryWindow({
  online: () => true, views: shallowRef({ "30": view }), anchors: new Map(), repairTail: () => undefined,
  journal: {
    ordered: () => tail, journalTail: () => end, previewAfter: () => [],
    showTail(_, next = tail) {
      if (!continuous) joinTop = document.querySelector<HTMLElement>(`[data-conversation-row="${retained}"]`)!.getBoundingClientRect().top
      view.events = next
      view.hasEarlier = next[0]!.seq !== "1"
      view.hasLater = false
    },
  },
  range: (id, active) => ({
    id, active, committed: new Map(), staged: new Map(),
    async page({ afterSeq, limit }) {
      reads++
      for (let i = 0; i < (continuous ? 5 : 1); i++) await frame()
      return events.slice(Number(afterSeq), Number(afterSeq) + limit!)
    },
  }),
})
const history: ConversationHistory = { view, store }

async function run() {
  await document.fonts.ready
  const root = document.querySelector<HTMLElement>("[data-session-scroll-viewport]")!
  const bottom = () => root.scrollHeight - root.clientHeight - root.scrollTop <= 1
  for (let i = 0; i < 20; i++) await frame()
  const range = root.scrollHeight - root.clientHeight
  if (!bottom() || range < 1 || (range >= root.clientHeight) !== continuous) throw new Error(`Unexpected initial wheel position ${root.scrollTop}/${range}`)
  const top = root.getBoundingClientRect().top
  const paragraphs = new Set<string>()
  const visible = () => {
    const rows = new Map<string, number>()
    const bottom = top + root.clientHeight - 180
    for (const row of root.querySelectorAll<HTMLElement>("[data-conversation-row]")) {
      const rect = row.getBoundingClientRect()
      if (rect.bottom <= top || rect.top >= bottom) continue
      rows.set(row.dataset.conversationRow!, rect.top)
      // A single row can span dozens of screens. Seeing its key does not
      // guarantee that the reader saw the text inside the Markdown window.
      if (resident) for (const p of row.querySelectorAll(".paragraph-node")) {
        const bounds = p.getBoundingClientRect()
        if (bounds.bottom > top && bounds.top < bottom && p.textContent.startsWith("Report 12, section ")) paragraphs.add(p.textContent)
      }
    }
    return rows
  }
  let previous = visible()
  let maxMovement = 0
  let joinDrift = 0
  const seen = new Set(previous.keys())
  let wheels = 0
  root.addEventListener("wheel", event => { if (event.isTrusted) wheels++ }, { passive: true })
  async function checkWheel(delta: number) {
    for (let i = 0; i < (continuous ? 2 : 10); i++) {
      await frame()
      const current = visible()
      // The preceding row's own top moves as it reflows. Check the reader's
      // input throughout the join, including frames with no further wheel.
      if (joinTop !== undefined) {
        const position = current.get(retained)
        if (position === undefined) throw new Error("Prepend lost the retained input")
        joinDrift = Math.max(joinDrift, Math.abs(position - joinTop))
        if (joinDrift > 2) throw new Error(`Prepend moved the retained input by ${joinDrift}px`)
        if (!document.querySelector("[data-scroll-to-bottom]")) throw new Error("Prepend resumed following")
      }
      const shared = joinTop !== undefined && previous.has(retained) ? retained : [...current.keys()].findLast(key => previous.has(key))
      if (!shared) throw new Error(`Wheel skipped the visible rows at ${root.scrollTop}`)
      const movement = previous.get(shared)! - current.get(shared)!
      if (Math.abs(movement) > Math.abs(delta) + 2 || movement * Math.sign(delta) < -2) {
        throw new Error(`${shared} moved ${movement}px after a ${delta}px wheel`)
      }
      maxMovement = Math.max(maxMovement, Math.abs(movement))
      for (const key of current.keys()) seen.add(key)
      previous = current
    }
    joinTop = undefined
    if (resident && wheels === 2) {
      const row = [...previous.keys()][0]!
      for (const height of [120, 28]) {
        statusHeight.value = height
        for (let i = 0; i < 4; i++) await frame()
        const y = visible().get(row)
        if (y === undefined || Math.abs(y - previous.get(row)!) > 2) throw new Error("Status resize displaced the reader")
      }
    }
    const atEdge = delta < 0 ? root.scrollTop <= 1 : bottom()
    const reached = atEdge && !(delta < 0 ? view.hasEarlier : view.hasLater)
    if (continuous && atEdge && !reached) {
      throw new Error(`Wheel ${wheels} stalled at an interior edge of events ${view.events[0]!.seq}–${view.events.at(-1)!.seq}`)
    }
    if (reached) {
      if (seen.size !== total * 2) throw new Error(`Wheel ${delta} exposed ${seen.size} of ${total * 2} rows: ${[...seen].join(", ")}`)
      if (resident && paragraphs.size !== paragraphCount(12)) throw new Error(`Wheel ${delta} exposed ${paragraphs.size} of ${paragraphCount(12)} paragraphs`)
      paragraphs.clear()
      seen.clear()
      for (const key of previous.keys()) seen.add(key)
      if (delta > 0 && document.querySelector("[data-scroll-to-bottom]")) throw new Error("Reader did not reattach")
    }
    return { reached, maxMovement, joinDrift, wheels, reads }
  }
  Object.assign(window, { checkWheel })
  return { range, wheelDelta: resident ? 500 : continuous ? 140 : 180, rows: total * 2 }
}
defineExpose({ run })
</script>

<template>
  <SessionConversationPane reading-id="30" session-id="30" :history="history" :ready="true" :revision="view.events.length" show-composer>
    <AgentConversation :events="view.events" :snapshot="view.snapshot">
      <template #live><div :style="{ height: statusHeight + 'px' }">Account active</div></template>
    </AgentConversation>
    <template #composer><div style="height: 180px" /></template>
  </SessionConversationPane>
</template>

<style scoped>
:global(#app) { display: flex; flex-direction: column; height: 100vh; }
</style>
