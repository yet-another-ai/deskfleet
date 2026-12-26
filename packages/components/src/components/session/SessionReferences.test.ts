import { getClient } from "@deskfleet/client/platform"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, setActivePinia } from "pinia"
import { computed, nextTick } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { afterEach, expect, test, vi } from "vitest"
import { accountSessionKey, createAccountSession, type AccountSession } from "../../composables/useAccountSession.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { groupResponseActivity, type ConversationTool } from "../../services/agent-conversation.ts"
import { agentResourceContextKey } from "../../services/agent-resources.ts"
import { sessionMcpTool } from "../../services/session-mcp-tool.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { fakeCentral, machineFixture } from "../../test/central.ts"
import SessionView from "../../views/SessionView.vue"
import AgentContent from "./AgentContent.vue"
import AgentMarkdown from "./AgentMarkdown.vue"
import AgentToolCall from "./AgentToolCall.vue"
import SessionRefChip from "./SessionRefChip.vue"

const wrappers: Array<{ unmount(): void }> = []
let account: AccountSession | undefined
afterEach(() => {
  for (const w of wrappers.splice(0)) w.unmount()
  account?.dispose()
  account = undefined
})

const record = (id: string, title: string, extra: Partial<AgentSessionRecord> = {}): AgentSessionRecord => ({
  id, title, provider: "codex", context: "worktree", lifecycle: "ready", archiveState: "active",
  lastEventSeq: "10", createdAt: "2026-12-09T00:00:00Z", updatedAt: "2026-12-09T00:00:00Z", ...extra,
})

test("session references work across MCP cards, chips, markdown, @session blocks, and origin menu", async () => {
  const steer: ConversationTool = { toolCallId: "2", title: "functions.mcp__deskfleet__deskfleet_remote_session_send", status: "failed", rawInput: { machineId: "m-3", sessionId: "42", prompt: "Check", delivery: "steer" } }
  expect(sessionMcpTool(steer)).toMatchObject({ action: "send", remote: true, delivery: "steer", target: { kind: "session", machineId: "m-3", sessionId: "42" }, isError: true })

  const pending: ConversationTool = { toolCallId: "3", title: "deskfleet_session_create", rawInput: { provider: "codex", prompt: "Inspect" } }
  Object.defineProperty(pending, "rawOutput", { get() { throw new Error("Should not inspect rawOutput") } })
  expect(groupResponseActivity([{ id: "1", kind: "tool", tool: { toolCallId: "r1", title: "R1" } }, { id: "2", kind: "tool", tool: { toolCallId: "r2", title: "R2" } }, { id: "3", kind: "tool", tool: pending }]).map(s => s.kind)).toEqual(["activity", "tool"])

  const pinia = createPinia()
  setActivePinia(pinia)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", name: "session", component: { template: "<div />" } }] })
  await router.push("/sessions/48")
  await router.isReady()
  const plugins = [pinia, router, i18n]
  const track = <T extends { unmount(): void }>(w: T): T => { wrappers.push(w); return w }
  const agents = useAgentSessionsStore(pinia)
  const openSessionWindow = vi.fn()
  agents.sessions["12"] = record("12", "Parent Session", { lastCompletedSeq: "10", lastReadSeq: "5" })
  agents.sessions["48"] = record("48", "Child Task", { origin: { kind: "delegated", sessionId: "12" } })
  agents.views["48"] = { snapshot: { session: agents.sessions["48"]!, runs: [], inputs: [], turns: [], permissions: [], elicitations: [] }, events: [], loading: false, syncing: false, error: null, historySeq: "0", snapshotSeq: "10" }

  const chip = track(mount(SessionRefChip, { props: { target: { kind: "session", sessionId: "48", entryId: "msg-7" } }, global: { plugins, provide: { [platformClientKey as symbol]: { ...getClient(), openSessionWindow } } } }))
  await chip.get("[data-session-ref-open]").trigger("click")
  await flushPromises()
  expect(router.currentRoute.value.query.entry).toBe("msg-7")
  await chip.get("[data-session-ref-open]").trigger("click", { ctrlKey: true })
  expect(openSessionWindow).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "48" }))

  account = createAccountSession(fakeCentral({ machines: [machineFixture("local-d", "team-1", "Local"), machineFixture("m-remote", "team-1", "Build Server")] }).central)
  await flushPromises()
  const remote = track(mount(SessionRefChip, {
    props: { target: { kind: "session", machineId: "m-remote", sessionId: "91" }, fallbackTitle: "Remote Build" },
    global: { plugins, provide: { [accountSessionKey as symbol]: account, [agentResourceContextKey as symbol]: computed(() => ({ target: { kind: "machine" as const, machineId: "local-d", teamId: "team-1" }, sessionId: "1" })) } },
  }))
  expect(remote.text()).toContain("Build Server")
  const pushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined)
  await remote.get("[data-session-ref-open]").trigger("click")
  expect(account.machineId.value).toBe("m-remote")
  expect(pushSpy).toHaveBeenCalledWith({ name: "session", params: { sessionId: "91" }, query: { machine: "m-remote", team: "team-1" } })
  pushSpy.mockRestore()

  const md = track(mount(AgentMarkdown, { props: { text: "See [Worker](deskfleet://sessions/48) and [Old](#/sessions/48).", final: true }, global: { plugins } }))
  await nextTick()
  expect(md.findAll("[data-session-ref-chip]")).toHaveLength(1)
  expect(md.find('a[href="#/sessions/48"]').exists()).toBe(true)

  const block = `Referenced DeskFleet Session: ${JSON.stringify({ kind: "session", originId: "o-1", workspaceId: "3", sessionId: "48" })}.\nFollow-up`
  const content = track(mount(AgentContent, { props: { content: [{ type: "text", text: "Check" }, { type: "text", text: block }] }, global: { plugins } }))
  expect(content.text()).not.toContain("Follow-up")
  expect(content.get("[data-referenced-session] [data-session-ref-chip]").text()).toContain("Child Task")

  const card = track(mount(AgentToolCall, { props: { tool: { toolCallId: "c1", title: "mcp.deskfleet.deskfleet_session_create", status: "completed", rawInput: { server: "deskfleet", tool: "deskfleet_session_create", arguments: { provider: "codex", prompt: "Inspect" } }, rawOutput: { result: { content: [{ type: "text", text: JSON.stringify({ session: { id: "48" } }) }] } } } }, global: { plugins } }))
  expect(card.get("[data-session-mcp-card]").text()).toContain("Child Task")

  const view = track(mount(SessionView, { props: { sessionId: "48" }, attachTo: document.body, global: { plugins, stubs: { SessionConversationPane: { template: "<div />" }, AgentOutline: { template: "<div />" }, SessionComposer: { template: "<div />" } } } }))
  await view.get('[aria-label="Session actions"]').trigger("pointerdown", { button: 0, ctrlKey: false })
  await view.get('[aria-label="Session actions"]').trigger("click")
  await flushPromises()
  const originItem = document.body.querySelector<HTMLButtonElement>('[data-session-action="open-origin"]')
  expect(originItem?.textContent).toContain("Parent Session")
  expect(originItem?.querySelector("[data-session-unread]")).not.toBeNull()
  originItem?.click()
  await flushPromises()
  expect(router.currentRoute.value.params.sessionId).toBe("12")
})
