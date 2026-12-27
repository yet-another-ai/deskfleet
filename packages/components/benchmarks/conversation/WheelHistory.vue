<script setup lang="ts">
import { reactive } from "vue"
import type { AgentEvent } from "@deskfleet/protocol/agent"
import AgentConversation from "../../src/components/session/AgentConversation.vue"
import SessionConversationPane from "../../src/components/session/SessionConversationPane.vue"
import type { ConversationHistory } from "../../src/composables/useConversationHistory.ts"
import { agentEvent, agentInput, agentSnapshot } from "../../src/test/agent.ts"

// One slightly overflowing turn, then six turns prepended at once. Keep
// the page read deterministic while exercising the real pane and virtualizer.
const snapshot = agentSnapshot()
const events: AgentEvent[] = []
for (let n = 1; n <= 7; n++) {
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
  const text = Array.from({ length: n === 7 ? 18 : 4 }, (_, i) => `Report ${n}, section ${i + 1}.`).join("\n\n")
  events.push({ ...agentEvent(events.length + 1, "input", input), turnId: id })
  events.push({ ...agentEvent(events.length + 1, "acp", { sessionId: "provider", update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text },
  } }), turnId: id })
  events.push({ ...agentEvent(events.length + 1, "turn", turn), turnId: id })
}
const end = snapshot.session.lastEventSeq = events.at(-1)!.seq
const view = reactive({ snapshot, events: events.slice(-3), hasEarlier: true, historySeq: end, snapshotSeq: end, loading: false, error: null })
const frame = () => new Promise<void>(done => requestAnimationFrame(() => done()))
const history: ConversationHistory = { view, store: {
  async pageHistory(_, target, _prepare, active) {
    if (target !== "earlier" || !view.hasEarlier) throw new Error(`Unexpected page ${target}`)
    await frame()
    if (active?.() === false) return false
    view.events = events
    view.hasEarlier = false
    return true
  },
  setHistoryAnchor() {}, finishPrint() {}, async scanHistory() {},
} }

async function run() {
  await document.fonts.ready
  const root = document.querySelector<HTMLElement>("[data-session-scroll-viewport]")!
  const bottom = () => root.scrollHeight - root.clientHeight - root.scrollTop <= 1
  for (let i = 0; i < 20; i++) await frame()
  const range = root.scrollHeight - root.clientHeight
  if (!bottom() || range < 1 || range >= root.clientHeight) throw new Error(`Expected a short tail at the bottom, got ${root.scrollTop}/${range}`)
  const top = root.getBoundingClientRect().top
  const visible = () => {
    const rows = new Map<string, number>()
    for (const row of root.querySelectorAll<HTMLElement>("[data-conversation-row]")) {
      const rect = row.getBoundingClientRect()
      if (rect.bottom > top && rect.top < top + root.clientHeight - 180) rows.set(row.dataset.conversationRow!, rect.top)
    }
    return rows
  }
  let previous = visible()
  let maxMovement = 0
  const seen = new Set(previous.keys())
  let wheels = 0
  root.addEventListener("wheel", event => { if (event.isTrusted) wheels++ }, { passive: true })
  async function checkWheel(delta: number) {
    for (let i = 0; i < 10; i++) {
      await frame()
      const current = visible()
      const shared = [...current.keys()].find(key => previous.has(key))
      if (!shared) throw new Error(`Wheel skipped the visible rows at ${root.scrollTop}`)
      const movement = previous.get(shared)! - current.get(shared)!
      if (Math.abs(movement) > Math.abs(delta) + 2 || movement * Math.sign(delta) < -2) {
        throw new Error(`${shared} moved ${movement}px after a ${delta}px wheel`)
      }
      maxMovement = Math.max(maxMovement, Math.abs(movement))
      for (const key of current.keys()) seen.add(key)
      previous = current
    }
    const reached = delta < 0 ? !view.hasEarlier && root.scrollTop <= 1 : bottom()
    if (reached) {
      if (seen.size !== 14) throw new Error(`Wheel ${delta} exposed ${seen.size} of 14 rows: ${[...seen].join(", ")}`)
      seen.clear()
      for (const key of previous.keys()) seen.add(key)
      if (delta > 0 && document.querySelector("[data-scroll-to-bottom]")) throw new Error("Reader did not reattach")
    }
    return { reached, maxMovement, wheels }
  }
  Object.assign(window, { checkWheel })
  return { range }
}
defineExpose({ run })
</script>

<template>
  <SessionConversationPane reading-id="30" session-id="30" :history="history" :ready="true" :revision="view.events.length" show-composer>
    <AgentConversation :events="view.events" :snapshot="view.snapshot" />
    <template #composer><div style="height: 180px" /></template>
  </SessionConversationPane>
</template>

<style scoped>
:global(#app) { display: flex; flex-direction: column; height: 100vh; }
</style>
