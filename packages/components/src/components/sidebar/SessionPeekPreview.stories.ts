import { ArrowUpRight, Pin } from "@lucide/vue"
import type { Meta, StoryObj } from "@storybook/vue3-vite"
import { ref } from "vue"
import type { AgentEvent, AgentSnapshot } from "@deskfleet/protocol/agent"
import SessionPeekDialog from "../session/SessionPeekDialog.vue"

const author = { kind: "user" as const, userId: "Lemon", sourceMachine: { originId: "mac", id: "m1" } }
const turns: readonly [string, string][] = [
  ["Can we prototype an iOS-style long-press preview for sidebar session titles?", "Yes—using a native `<dialog>` in the top layer with `closedby=\"any\"` and `overscroll-behavior: contain` gives us a blurred backdrop, smooth vertical scrolling, and light-dismiss without changing the active route."],
  ["Make sure I can scroll up and down inside the preview, and only navigate when tapping Open.", "Done:\n\n1. Long-press opens the scrollable preview card and suppresses the trailing click.\n2. The conversation body scrolls independently and starts at the latest message.\n3. Tapping **Open session** closes the overlay and navigates via Vue Router."],
  ["Does it avoid marking the session as read while peeking?", "Yes—`readConversationPreview()` fetches a read-only snapshot and recent events without touching `activeSessionId`, releasing the current session's history, or calling `markRead()`."],
]

const inputs = turns.map(([text], idx) => ({
  id: `in-${idx + 1}`, sessionId: "peek-demo-1", submissionCommandId: `cmd-${idx + 1}`, author,
  content: [{ type: "text" as const, text }], acceptedSeq: String(idx * 2 + 1),
  state: "delivered" as const, requestedDelivery: "backlog" as const, createdAt: "2026-12-24T08:00:00Z",
}))
const snapshot: AgentSnapshot = {
  session: { id: "peek-demo-1", workspaceId: "ws-1", provider: "codex", title: "Implement iOS-style long-press session peek", context: "worktree", lifecycle: "ready", archiveState: "active", lastEventSeq: String(turns.length * 2), createdAt: "2026-12-24T08:00:00Z", updatedAt: "2026-12-24T08:15:00Z", capabilities: { steering: true, resume: true } },
  runs: [], inputs, turns: [], permissions: [], elicitations: [],
}
const events: AgentEvent[] = turns.flatMap(([, reply], idx) => [
  { sessionId: "peek-demo-1", seq: String(idx * 2 + 1), kind: "input", payload: inputs[idx]!, createdAt: "2026-12-24T08:00:00Z", runGeneration: 1, turnId: `t${idx + 1}` },
  { sessionId: "peek-demo-1", seq: String(idx * 2 + 2), kind: "acp", payload: { sessionId: "provider-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } }, createdAt: "2026-12-24T08:01:00Z", runGeneration: 1, turnId: `t${idx + 1}` },
])

const meta = {
  title: "Interactive & Collapsible/Pickers & Menus/SessionPeekDialog",
  component: SessionPeekDialog,
  tags: ["autodocs"],
  args: {
    sessionId: "peek-demo-1",
    title: "Implement iOS-style long-press session peek",
    machineName: "MacBook Pro",
    context: "worktree",
    online: true,
    initialPreview: { snapshot, events, hasEarlier: true },
  },
  render: args => ({
    components: { SessionPeekDialog },
    setup() {
      const open = ref(true)
      const status = ref("Current route: /sessions/current-page")
      const actions = [
        { id: "open", label: "Open session", icon: ArrowUpRight, tone: "accent" as const, run: () => { status.value = `Navigated to /sessions/${args.sessionId}` } },
        { id: "pin", label: "Pin session", icon: Pin, run: () => { status.value = "Pinned session" } },
      ]
      return { args, open, status, actions }
    },
    template: `
      <div class="flex flex-col items-start gap-3 p-4">
        <p class="m-0 text-sm text-ui-text-muted">{{ status }}</p>
        <button type="button" class="rounded-lg border border-ui-border bg-ui-surface px-3 py-1.5 text-sm hover:bg-ui-hover" @click="open = true">Open Peek Preview</button>
        <SessionPeekDialog v-if="open" v-bind="args" :actions="actions" @close="open = false" />
      </div>
    `,
  }),
} satisfies Meta<typeof SessionPeekDialog>

export default meta
export const Default: StoryObj<typeof meta> = {}
