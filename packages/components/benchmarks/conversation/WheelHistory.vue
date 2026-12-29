<script setup lang="ts">
import { reactive, ref, shallowRef, watch } from "vue"
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable"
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
  // The adjoining response is much taller than the original tail.
  const sections = paragraphCount(n)
  const text = Array.from({ length: sections }, (_, i) => {
    const label = `Report ${n}, section ${i + 1}.`
    if (!resident || n !== 12) return label
    // Mix single lines, wrapped prose and heading margins across block windows.
    const heading = i % 23 === 0 ? `### Review group ${i / 23 + 1}\n\n` : ""
    const detail = i % 7 === 0 ? " Compare the **current** results against the previous run.".repeat(3 + i % 5) : ""
    return heading + label + detail
  }).join("\n\n")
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
let readsAtStart: number | undefined
if (!continuous) watch(() => view.events, () => {
  joinTop = document.querySelector<HTMLElement>(`[data-conversation-row="${retained}"]`)!.getBoundingClientRect().top
}, { flush: "sync" })
// Only the wire read and live journal are local. Exercise the real page
// selection and anchor checks as the mounted transcript grows.
const store = useAgentHistoryWindow({
  online: () => true, views: shallowRef({ "30": view }), anchors: new Map(), repairTail: () => undefined,
  journal: {
    ordered: () => tail, journalTail: () => end, previewAfter: () => [],
    showTail(_, next = tail) {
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

function appendTurn(state: "completed" | "running") {
  const turnId = String(view.snapshot.turns.length + 1)
  const input = agentInput({ id: turnId, turnId, acceptedSeq: String(view.events.length + 1), state: "delivered", actualDelivery: "turn_start" })
  view.snapshot.inputs.push(input)
  view.snapshot.turns.push({ id: turnId, initialInputId: input.id, sessionId: "30", dispatchCommandId: turnId,
    runGeneration: 1, state, startedAt: "2026-01-01T00:00:00Z" })
  view.events.push({ ...agentEvent(view.events.length + 1, "input", input), turnId })
  return function append(sessionId: string, update: SessionUpdate) {
    const event = agentEvent(view.events.length + 1, "acp", { sessionId, update })
    view.events.push({ ...event, turnId })
    view.snapshot.session.lastEventSeq = view.snapshotSeq = view.historySeq = event.seq
    return event.seq
  }
}

// The child and the surviving parent answer share one row, so its top
// cannot detect this jump.
async function checkSubagentCollapse(root: HTMLElement, state: "completed" | "running") {
  const append = appendTurn(state)
  const sessionId = `child-${view.snapshot.turns.length}`
  const message = (prefix: string, count: number): SessionUpdate => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: Array.from({ length: count }, (_, i) => `${prefix} paragraph **${i + 1}**.`).join("\n\n") },
  })
  append("provider", { sessionUpdate: "subagent_update", sessionId, title: "Reviewer", state: { state: "running" } })
  append(sessionId, message("Review", 100))
  const answer = append("provider", message("Answer", 80))
  for (let i = 0; i < 10; i++) await frame()
  const anchor = root.querySelector(`[data-conversation-entry="message-${answer}"] .paragraph-node`)
  // In a completed turn the entire work section closes, including the child trigger.
  const trigger = anchor?.closest("[data-conversation-row]")?.querySelector(state === "running" ? "[data-subagent] button" : "[data-turn-work]")
  if (!anchor || trigger?.getAttribute("aria-expanded") !== "true") throw new Error(`Expected a running subagent above the ${state} answer`)
  const offset = () => anchor.getBoundingClientRect().top - root.getBoundingClientRect().top
  root.scrollTop += offset() - 30
  for (let i = 0; i < 10; i++) await frame()
  const before = offset()
  const height = root.scrollHeight
  if (Math.abs(before - 30) > 2 || !document.querySelector("[data-scroll-to-bottom]")) throw new Error(`Failed to detach at the ${state} answer`)
  append("provider", { sessionUpdate: "subagent_update", sessionId, state: { state: "idle", stopReason: "end_turn" } })
  let drift = 0
  const checkPosition = async () => {
    for (let i = 0; i < 12; i++) {
      await frame()
      if (!anchor.isConnected) throw new Error(`Replaced the ${state} answer`)
      drift = Math.max(drift, Math.abs(offset() - before))
      if (drift > 2) throw new Error(`Displaced the ${state} answer by ${drift}px`)
    }
  }
  await checkPosition()
  if (trigger.getAttribute("aria-expanded") !== "false" || height - root.scrollHeight < root.clientHeight) throw new Error("Idle subagent did not collapse")
  if (state === "running") {
    view.snapshot.turns.at(-1)!.state = "completed"
    await checkPosition()
    if (!anchor.closest("[data-conversation-row]")?.querySelector('[data-turn-work][aria-expanded="false"]')) throw new Error("Parent work did not fold")
  }
  return drift
}

// Read a tool list between siblings that are still reporting work.
async function startInterleaved(root: HTMLElement) {
  const append = appendTurn("running")
  const counts = { alpha: 10, bravo: 10, reader: 60, charlie: 10, delta: 30 }
  let serial = 0
  const tool = (id: string) => append(id, {
    sessionUpdate: "tool_call", toolCallId: String(++serial), title: `Inspect file ${serial}`, kind: "read", status: "completed",
  })
  for (const sessionId of Object.keys(counts)) append("provider", { sessionUpdate: "subagent_update", sessionId, title: sessionId, state: { state: "running" } })
  for (let n = 0; n < counts.reader; n++) {
    for (const [id, count] of Object.entries(counts)) if (n < count) tool(id)
  }
  for (let i = 0; i < 6; i++) await frame()
  root.scrollTop = root.scrollHeight
  for (let i = 0; i < 6; i++) await frame()
  if (document.querySelector("[data-scroll-to-bottom]")) throw new Error("Expected to follow the last subagent")
  let anchor = root.querySelectorAll('[data-provider-session="delta"] [data-conversation-entry]')[20]!
  const offset = () => anchor.getBoundingClientRect().top - root.getBoundingClientRect().top
  let before = offset()
  let gestures = 0
  let drift = 0
  const trip = [-70, -70, -70, 70, 70, 70]
  root.addEventListener("wheel", event => {
    if (!event.isTrusted) return
    gestures++
    tool("alpha")
    tool("charlie")
  }, { passive: true })
  async function checkInterleaved(delta: number) {
    // The first wheel leaves the live end. Each subsequent trip crosses
    // a sibling collapse on the first downward gesture.
    const step = (gestures - 2) % trip.length
    for (let i = 0; i < 6; i++) {
      await frame()
      if (!anchor.isConnected) throw new Error("Replaced the visible subagent tool")
      const moved = before - offset()
      const error = i === 5 ? Math.abs(moved - delta) : Math.max(0, -moved * Math.sign(delta), Math.abs(moved) - Math.abs(delta))
      drift = Math.max(drift, error)
      if (drift > 2) throw new Error(`Subagent tool moved ${moved}px after wheel ${gestures} of ${delta}px on frame ${i + 1}`)
      if (i === 1) {
        tool("delta")
        if (step === trip.indexOf(70)) append("provider", { sessionUpdate: "subagent_update", sessionId: "bravo", state: { state: "idle", stopReason: "end_turn" } })
        else if (step === trip.length - 1) append("provider", { sessionUpdate: "subagent_update", sessionId: "bravo", state: { state: "running" } })
        else tool("alpha")
      }
    }
    if (!document.querySelector("[data-scroll-to-bottom]")) throw new Error("Streaming resumed following during a gesture")
    if (gestures === 1) {
      anchor = root.querySelectorAll('[data-provider-session="reader"] [data-conversation-entry]')[30]!
      root.scrollTop += offset() - 230
      for (let i = 0; i < 6; i++) await frame()
      if (Math.abs(offset() - 230) > 2) throw new Error("Could not detach within the subagent tools")
    }
    // Repeat the round trip without the browser's native compensation.
    if (gestures === 1 + trip.length) root.style.overflowAnchor = "none"
    before = offset()
    return { gestures, drift }
  }
  Object.assign(window, { checkInterleaved })
  return [-70, ...trip, ...trip]
}

async function run() {
  await document.fonts.ready
  const root = document.querySelector<HTMLElement>("[data-session-scroll-viewport]")!
  const bottom = () => root.scrollHeight - root.clientHeight - root.scrollTop <= 1
  for (let i = 0; i < 20; i++) await frame()
  const range = root.scrollHeight - root.clientHeight
  if (!bottom() || range < 1 || (range >= root.clientHeight) !== continuous) throw new Error(`Unexpected initial wheel position ${root.scrollTop}/${range}`)
  const top = root.getBoundingClientRect().top
  const paragraphs = new Set<string>()
  const mounted = new Map<string, HTMLElement>()
  const visible = () => {
    const rows = new Map<string, number>()
    const sections = new Map<string, number>()
    const bottom = top + root.clientHeight - 180
    const elements = root.querySelectorAll<HTMLElement>("[data-conversation-row]")
    for (const row of elements) {
      const key = row.dataset.conversationRow!
      if (mounted.has(key) && mounted.get(key) !== row) throw new Error(`Replaced loaded row ${key}`)
      mounted.set(key, row)
      const rect = row.getBoundingClientRect()
      if (rect.bottom <= top || rect.top >= bottom) continue
      rows.set(key, rect.top)
      // A single row can span dozens of screens. Seeing its key does not
      // guarantee that the reader saw the text inside the Markdown window.
      if (resident) for (const p of row.querySelectorAll(".paragraph-node")) {
        const bounds = p.getBoundingClientRect()
        if (bounds.bottom <= top || bounds.top >= bottom) continue
        const label = p.textContent.match(/^Report 12, section \d+\./u)?.[0]
        if (label) {
          paragraphs.add(label)
          sections.set(label, bounds.top)
        }
      }
    }
    if (elements.length !== mounted.size) throw new Error("A loaded row was unmounted while scrolling")
    return { rows, sections }
  }
  let previous = visible()
  let maxMovement = 0
  let maxParagraphDriftPx = 0
  let joinDrift = 0
  const seen = new Set(previous.rows.keys())
  let wheels = 0
  root.addEventListener("wheel", event => { if (event.isTrusted) wheels++ }, { passive: true })
  async function checkWheel(delta: number) {
    const start = previous.sections
    const frames = continuous ? 2 : 10
    for (let i = 0; i < frames; i++) {
      await frame()
      const current = visible()
      // Report 12 is far from both scroll limits. One gesture must move its
      // text by the full delta, even when the row's own top never jumps.
      if (start.size && current.sections.size) {
        const shared = [...start.keys()].find(key => current.sections.has(key))
        if (!shared) throw new Error(`Wheel skipped from ${[...start.keys()][0]} to ${[...current.sections.keys()][0]}`)
        const moved = start.get(shared)! - current.sections.get(shared)!
        const drift = i === frames - 1 ? Math.abs(moved - delta) : Math.max(0, -moved * Math.sign(delta), Math.abs(moved) - Math.abs(delta))
        maxParagraphDriftPx = Math.max(maxParagraphDriftPx, drift)
        if (drift > 2) throw new Error(`${shared} moved ${moved}px after a ${delta}px wheel on frame ${i + 1}`)
      }
      // The preceding row's own top moves as it reflows. Check the reader's
      // input throughout the join, including frames with no further wheel.
      if (joinTop !== undefined) {
        const position = current.rows.get(retained)
        if (position === undefined) throw new Error("Prepend lost the retained input")
        joinDrift = Math.max(joinDrift, Math.abs(position - joinTop))
        if (joinDrift > 2) throw new Error(`Prepend moved the retained input by ${joinDrift}px`)
        if (!document.querySelector("[data-scroll-to-bottom]")) throw new Error("Prepend resumed following")
      }
      const shared = joinTop !== undefined && previous.rows.has(retained) ? retained : [...current.rows.keys()].findLast(key => previous.rows.has(key))
      if (!shared) throw new Error(`Wheel skipped the visible rows at ${root.scrollTop}`)
      const movement = previous.rows.get(shared)! - current.rows.get(shared)!
      if (Math.abs(movement) > Math.abs(delta) + 2 || movement * Math.sign(delta) < -2) {
        throw new Error(`${shared} moved ${movement}px after a ${delta}px wheel`)
      }
      maxMovement = Math.max(maxMovement, Math.abs(movement))
      for (const key of current.rows.keys()) seen.add(key)
      previous = current
    }
    joinTop = undefined
    if (resident && wheels === 2) {
      const row = [...previous.rows.keys()][0]!
      for (const height of [120, 28]) {
        statusHeight.value = height
        for (let i = 0; i < 4; i++) await frame()
        const y = visible().rows.get(row)
        if (y === undefined || Math.abs(y - previous.rows.get(row)!) > 2) throw new Error("Status resize displaced the reader")
      }
    }
    const atEdge = delta < 0 ? root.scrollTop <= 1 : bottom()
    const reached = atEdge && !(delta < 0 ? view.hasEarlier : view.hasLater)
    if (continuous && atEdge && !reached) {
      throw new Error(`Wheel ${wheels} stalled at an interior edge of events ${view.events[0]!.seq}–${view.events.at(-1)!.seq}`)
    }
    if (reached) {
      if (delta < 0) readsAtStart = reads
      else if (reads !== readsAtStart) throw new Error(`Returning through loaded rows took ${reads} reads instead of ${readsAtStart} total`)
      if (seen.size !== total * 2) throw new Error(`Wheel ${delta} exposed ${seen.size} of ${total * 2} rows: ${[...seen].join(", ")}`)
      if (resident && paragraphs.size !== paragraphCount(12)) throw new Error(`Wheel ${delta} exposed ${paragraphs.size} of ${paragraphCount(12)} paragraphs`)
      paragraphs.clear()
      seen.clear()
      for (const key of previous.rows.keys()) seen.add(key)
      if (delta > 0 && document.querySelector("[data-scroll-to-bottom]")) throw new Error("Reader did not reattach")
    }
    const subagentDriftPx = reached && delta > 0 && resident
      ? Math.max(await checkSubagentCollapse(root, "completed"), await checkSubagentCollapse(root, "running"))
      : undefined
    return { reached, maxMovement, maxParagraphDriftPx, subagentDriftPx, joinDrift, wheels, reads, readsAtStart, mountedRows: mounted.size }
  }
  function startTab() {
    // Start before the first row in tab order but keep the live end on screen.
    const first = mounted.get("input-1")!
    const style = getComputedStyle(first)
    if (style.contentVisibility !== "auto" || !(parseFloat(style.containIntrinsicBlockSize.replace(/^auto /u, "")) > 0)) {
      throw new Error("Offscreen input missing its measured intrinsic height or content visibility")
    }
    const list = first.parentElement!
    list.tabIndex = -1
    list.focus({ preventScroll: true })
    if (document.activeElement !== list || !bottom()) throw new Error("Could not set up offscreen keyboard navigation")
  }
  async function checkTab() {
    await frame()
    await frame()
    const active = document.activeElement
    if (!active || !mounted.get("input-1")!.contains(active)) throw new Error("Tab skipped the first loaded input")
    const rect = active.getBoundingClientRect()
    if (!active.checkVisibility({ contentVisibilityAuto: true }) || rect.bottom <= top || rect.top >= top + root.clientHeight - 180) {
      throw new Error("Focused action remained offscreen after Tab")
    }
    return active.closest<HTMLElement>("[data-conversation-row]")!.dataset.conversationRow
  }
  Object.assign(window, { checkWheel, startTab, checkTab, startInterleaved: () => startInterleaved(root) })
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
