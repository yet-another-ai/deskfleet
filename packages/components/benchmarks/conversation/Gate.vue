<script setup lang="ts">
import { useEventListener, usePerformanceObserver } from "@vueuse/core"
import { nextTick, watch } from "vue"
import { useRouter } from "vue-router"
import DesktopWindowLayout from "../../src/components/chrome/DesktopWindowLayout.vue"
import type { WindowItem } from "../../src/components/chrome/window-manager-types.ts"
import AgentConversation from "../../src/components/session/AgentConversation.vue"
import SessionConversationPane from "../../src/components/session/SessionConversationPane.vue"
import TerminalSurface from "../../src/components/terminal/TerminalSurface.vue"
import { useConversationProjection } from "../../src/composables/useConversationProjection.ts"
import { createConversationProjector } from "../../src/services/conversation-projector.ts"
import { FINAL_MARKER } from "./fixture.ts"
import { sequenceCompare } from "../../src/stores/agent-sessions-shared.ts"
import { gateHistory } from "./gate-history.ts"

const props = defineProps<{ turns: number; chunks: number; intervalMs: number }>()
const router = useRouter()
const { id, view, store, pending, completion, receive } = gateHistory(props.turns, props.chunks)
const project = createConversationProjector()
const projection = useConversationProjection(() => view.events, () => view.snapshot, project)
const history = { view, store, prepare: project.prepare }
const windows: WindowItem[] = [
  { id: "chat", title: "Session" },
  { id: "terminal:1", slot: "terminal", title: "Terminal", renderer: "always" },
]
const banner = "Checking packages...\n".repeat(1000) + "Ready"
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
const viewport = () => document.querySelector<HTMLElement>("[data-session-scroll-viewport]")!
async function until(ready: () => boolean, label: string, details?: () => object) {
  const deadline = performance.now() + 15_000
  while (!ready()) {
    if (performance.now() >= deadline) {
      const state = details ? ` ${JSON.stringify(details())}` : ""
      throw new Error(`Timed out waiting for ${label}${state}`)
    }
    await frame()
  }
}
function distribution(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  return { count: samples.length, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) }
}

const longTasks: number[] = []
const observer = usePerformanceObserver({ type: "longtask", immediate: false }, list => {
  for (const entry of list.getEntries()) longTasks.push(entry.duration)
})
const tabSwitchMs: number[] = []
const eventToFrameMs: number[] = []
const deliveryTimes: number[] = []
let delivered = 0
let painted = 0
let started = 0
const firstSeq = Number(pending[0]!.seq)
// Measure journal acceptance through Vue flush and the next animation frame.
// Anchor each sample at the receive that produced it so concurrent tab switches
// delaying setTimeout do not attribute schedule debt to earlier events in a
// catch-up batch. The producer still uses an absolute 16 ms schedule, so a
// delayed renderer cannot reduce offered load. Long tasks remain the starvation
// budget.
watch(() => view.historySeq, async seq => {
  const through = Math.min(pending.length, Number(seq) - firstSeq + 1)
  if (through <= painted) return
  const from = painted
  painted = through
  await nextTick()
  await frame()
  const now = performance.now()
  for (let index = from; index < through; index++) eventToFrameMs.push(now - deliveryTimes[index]!)
}, { flush: "post" })

function startStream() {
  observer.start()
  started = performance.now()
  function deliver() {
    const due = Math.floor((performance.now() - started) / props.intervalMs) + 1
    while (delivered < due && delivered < pending.length) {
      deliveryTimes.push(performance.now())
      receive(pending[delivered++]!)
    }
    if (delivered === pending.length) receive(completion)
    else setTimeout(deliver, Math.max(0, started + delivered * props.intervalMs - performance.now()))
  }
  deliver()
}

let tabStarted = 0
let overlappingSwitches = 0
function tabTarget(terminal: boolean) {
  const tab = document.querySelector<HTMLElement>(`[data-window-tab-id="${terminal ? "terminal:1" : "chat"}"]`)!
  const box = tab.getBoundingClientRect()
  tabStarted = performance.now()
  return { x: box.left + 12, y: box.top + box.height / 2 }
}
async function switched(terminal: boolean) {
  await until(() => {
    const target = terminal ? document.querySelector(".xterm-screen") : viewport()?.querySelector("[data-conversation-row]")
    return !!target?.checkVisibility({ visibilityProperty: true }) && target.getBoundingClientRect().height > 0
      && !!document.querySelector(`.dv-active-tab [data-window-tab-id="${terminal ? "terminal:1" : "chat"}"]`)
  }, terminal ? "terminal panel" : "chat panel")
  await frame()
  tabSwitchMs.push(performance.now() - tabStarted)
  if (delivered > 0 && delivered < pending.length) overlappingSwitches++
}

let wheels = 0
let earlierPages = 0
let laterPages = 0
let liveJoins = 0
let maxAnchorDriftPx = 0
let maxLiveJoinDriftPx = 0
let maxWheelDriftPx = 0
let previous: ReturnType<typeof measureViewport>
let pageAnchor: { key: string; top: number; live: boolean; frames: number } | undefined
const forwardTurns = 20
let firstPass = true

// Skip the explicit locate. Observe adjacent reads synchronously while
// the previous DOM is still mounted, including the first join to live.
watch(() => view.events, (events, old) => {
  if (!view.paging || !previous) return
  const earlier = sequenceCompare(events[0]!.seq, old[0]!.seq) < 0
  const later = sequenceCompare(events.at(-1)!.seq, old.at(-1)!.seq) > 0
  if (earlier === later || pageAnchor) throw new Error("Unexpected history window change during a wheel")
  const farEdge = earlier ? -1 : 0
  if (events.at(farEdge)!.seq !== old.at(farEdge)!.seq) throw new Error("An adjacent read discarded loaded history")
  if (earlier) earlierPages++
  else laterPages++
  const live = later && !view.hasLater
  if (live) liveJoins++
  // Pin a row the reader already saw before the gesture. Never reselect it
  // after seeing how far the published page moved.
  const { rows } = measureViewport()
  const key = [...rows.keys()].findLast(id => previous.rows.has(id))
  if (!key) throw new Error("Page has no retained row before publication")
  pageAnchor = { key, top: rows.get(key)!, live, frames: 0 }
}, { flush: "sync" })
useEventListener(document, "wheel", event => {
  if (event.isTrusted && viewport()?.contains(event.target as Node)) wheels++
}, { passive: true, capture: true })
function measureViewport() {
  const rows = new Map<string, number>()
  const root = viewport()
  const box = root.getBoundingClientRect()
  for (const row of root.querySelectorAll<HTMLElement>("[data-conversation-row]")) {
    const rect = row.getBoundingClientRect()
    if (rect.bottom > box.top && rect.top < box.bottom) rows.set(row.dataset.conversationRow!, rect.top - box.top)
  }
  return { rows, top: root.scrollTop, max: root.scrollHeight - root.clientHeight }
}
const seen = new Set<string>()
const distanceToBottom = () => viewport().scrollHeight - viewport().clientHeight - viewport().scrollTop
const bottom = () => distanceToBottom() <= 1
async function streamFinished() {
  const hasMarker = () => viewport().innerText.includes(FINAL_MARKER)
  const hasDiagram = () => !!viewport().querySelector("[data-mermaid-stage] svg")
  await until(() => painted === pending.length && view.historySeq === completion.seq
    && hasMarker() && hasDiagram() && bottom(), "final response, Mermaid and live edge", () => ({
    delivered, painted, pending: pending.length, historySeq: view.historySeq, completionSeq: completion.seq,
    marker: hasMarker(), diagram: hasDiagram(), distanceToBottomPx: distanceToBottom(),
  }))
  // Growing history needs no forward reads on reversal. Start on a distinct
  // historical page to exercise forward joins before the full round trip.
  const entry = `input-${view.snapshot!.inputs[props.turns - forwardTurns]!.id}`
  await router.replace({ query: { entry } })
  await until(() => !!view.hasLater && !view.paging && hasDiagram()
    && !!viewport().querySelector(`[data-conversation-row="${entry}"][data-conversation-located]`), "historical input and diagram")
  for (let i = 0; i < 8; i++) await frame()
  previous = measureViewport()
  if (!previous.rows.has(entry)) throw new Error("Located input left the viewport before native scrolling")
  for (const key of previous.rows.keys()) seen.add(key)
}

async function checkWheel(delta: number) {
  // Save the old bounds. A page can change both the scroll range and the
  // scroll offset before the next frame without moving the retained rows.
  const expected = Math.max(-previous.top, Math.min(delta, previous.max - previous.top))
  let current = previous
  for (let i = 0; i < 5 || view.paging || (pageAnchor && pageAnchor.frames < 12); i++) {
    if (i > 120) throw new Error("History read stalled")
    await frame()
    if (view.pageError) throw new Error(view.pageError.message)
    current = measureViewport()
    if (![...current.rows.keys()].some(key => previous.rows.has(key))) throw new Error(`Wheel skipped visible rows at ${current.top}`)
    for (const key of current.rows.keys()) seen.add(key)
    if (pageAnchor) {
      const { key, top, live } = pageAnchor
      const position = current.rows.get(key)
      if (position === undefined) throw new Error(`Page lost its anchor ${key}`)
      const drift = Math.abs(position - top)
      maxAnchorDriftPx = Math.max(maxAnchorDriftPx, drift)
      if (live) maxLiveJoinDriftPx = Math.max(maxLiveJoinDriftPx, drift)
      pageAnchor.frames++
    }
  }
  // Also catch late reflow between page reads, including after a wheel
  // that never requested history. Compare actual motion with native input.
  for (const [key, top] of previous.rows) {
    const position = current.rows.get(key)
    if (position !== undefined) maxWheelDriftPx = Math.max(maxWheelDriftPx, Math.abs(top - position - expected))
  }
  pageAnchor = undefined
  previous = current
  const reached = delta < 0 ? !view.hasEarlier && viewport().scrollTop <= 1 : !view.hasLater && bottom()
  if (reached) {
    if (firstPass) {
      if (delta < 0 || liveJoins !== 1 || seen.size < (forwardTurns + 1) * 2) throw new Error("Forward traversal missed the live join or intervening rows")
      firstPass = false
    } else if (seen.size !== (props.turns + 1) * 2) throw new Error(`Wheel ${delta} exposed ${seen.size} rows`)
    seen.clear()
    for (const key of previous.rows.keys()) seen.add(key)
    if (delta > 0 && document.querySelector("[data-scroll-to-bottom]")) throw new Error("Reader failed to reattach")
  }
  return { wheels, reached }
}
async function finished() {
  const response = [...viewport().querySelectorAll<HTMLElement>("[data-conversation-row]")].at(-1)!
  response.querySelector<HTMLButtonElement>("[data-turn-work]")!.click()
  await frame()
  response.querySelector<HTMLButtonElement>('[data-activity-trigger][aria-expanded="false"]')?.click()
  await frame()
  response.querySelector<HTMLButtonElement>('button[class~="group/tool"][aria-expanded="false"]')?.click()
  await until(() => response.innerText.includes("value127 = 1 + 127"), "expanded tool diff")
  await frame()
  observer.stop()
  return {
    eventToFrameMs: distribution(eventToFrameMs), longTasks: { count: longTasks.length, maxMs: Math.max(...longTasks, 0) },
    tabSwitchMs: distribution(tabSwitchMs), overlappingSwitches, earlierPages, laterPages, wheels,
    liveJoins, maxAnchorDriftPx, maxLiveJoinDriftPx, maxWheelDriftPx,
  }
}

async function run() {
  if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) throw new Error("Long task measurement is required")
  await document.fonts.ready
  await until(() => !!viewport()?.querySelector<HTMLImageElement>("[data-user-message-bubble] img")?.naturalWidth && bottom(), "decoded attachment in initial transcript")
  Object.assign(window, { startStream, tabTarget, switched, streamFinished, checkWheel, finished })
  return { wheelDelta: 360 }
}
defineExpose({ run })
</script>

<template>
  <DesktopWindowLayout :windows="windows" :actions="[]" default-active-id="chat" :show-add-menu="false">
    <template #panel-chat>
      <div class="flex h-full min-h-0 flex-col">
        <SessionConversationPane :reading-id="id" :session-id="id" :history="history" :revision="view.events.length" ready>
          <AgentConversation :events="view.events" :snapshot="view.snapshot ?? undefined" :projection="projection" />
        </SessionConversationPane>
      </div>
    </template>
    <template #panel-terminal><TerminalSurface :banner="banner" interactive /></template>
  </DesktopWindowLayout>
</template>

<style scoped>
:global(#app) { display: flex; flex-direction: column; height: 100vh; }
</style>
