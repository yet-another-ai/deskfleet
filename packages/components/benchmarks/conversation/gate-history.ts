import { reactive, shallowRef } from "vue"
import { recentHistoryStart } from "../../src/stores/agent-history.ts"
import { useAgentHistoryWindow } from "../../src/stores/agent-history-window.ts"
import { useAgentSessionJournal } from "../../src/stores/agent-sessions-journal.ts"
import type { AgentSessionView } from "../../src/stores/agent-sessions-shared.ts"
import { createFixture } from "./fixture.ts"

function attachment() {
  const canvas = document.createElement("canvas")
  canvas.width = 256
  canvas.height = 144
  const context = canvas.getContext("2d")!
  const gradient = context.createLinearGradient(0, 0, canvas.width, canvas.height)
  gradient.addColorStop(0, "#384996")
  gradient.addColorStop(1, "#3dcca0")
  context.fillStyle = gradient
  context.fillRect(0, 0, canvas.width, canvas.height)
  return canvas.toDataURL("image/png").split(",")[1]!
}

/** Use the production journal, trim policy, range reader and page joins.
 * Only the historical source and incoming ACP events are local fixtures. */
export function gateHistory(turns: number, chunks: number) {
  const fixture = createFixture({ turns, chunks }, { image: attachment() })
  const { snapshot, events, pending, completion } = fixture
  const { id, lastEventSeq } = snapshot.session
  const after = recentHistoryStart(snapshot)
  const view = reactive<AgentSessionView>({
    snapshot, events: [], historyAfter: after, historySeq: after, snapshotSeq: lastEventSeq,
    loading: false, error: null, hasEarlier: true,
  })
  const views = shallowRef({ [id]: view })
  const anchors = new Map<string, string>()
  const journal = useAgentSessionJournal({
    views, anchors, view: () => view, sessions: shallowRef({ [id]: snapshot.session }), optimisticInputs: shallowRef({}),
    deletedSessions: new Set(), retainedDisplays: new Set(), cold: new Set(), isDisposed: () => false,
    updateSession() {}, commandReceived() {}, configurationEventReceived() {}, snapshotAdvanced() {},
    async readHistory() { throw new Error("Unexpected live journal gap") },
  })
  journal.remember(events.slice(Number(after)), { id, complete: true })
  const store = useAgentHistoryWindow({
    views, journal, anchors, online: () => true,
    repairTail() { throw new Error("Unexpected tail repair") },
    range: (id, active) => ({
      id, active, committed: new Map(), staged: new Map(),
      async page({ afterSeq, limit = events.length }) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        return events.slice(Number(afterSeq), Number(afterSeq) + limit)
      },
    }),
  })
  return { id, view, store, pending, completion, receive: journal.eventReceived }
}
