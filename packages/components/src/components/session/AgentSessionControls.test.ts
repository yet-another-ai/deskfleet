import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import type { AgentEvent } from "@deskfleet/protocol/agent"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { RUNNING_SEND_BEHAVIOR_STORAGE_KEY } from "../../composables/useRunningSendBehavior.ts"
import { agentEvent, agentInput, agentPermission, agentSnapshot, actor } from "../../test/agent.ts"
import { selectOption } from "../../test/controls.ts"
import AgentConversation from "./AgentConversation.vue"
import AgentBacklog from "./AgentBacklog.vue"
import AgentPermissions from "./AgentPermissions.vue"
import SessionComposer from "../composer/SessionComposer.vue"
import PreferencesSettings from "../settings/PreferencesSettings.vue"
const wrappers: VueWrapper[] = []
let pinia: ReturnType<typeof createPinia>
beforeEach(() => { pinia = createPinia(); setActivePinia(pinia) })
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  disposePinia(pinia)
  localStorage.removeItem(RUNNING_SEND_BEHAVIOR_STORAGE_KEY)
})
const button = (view: VueWrapper, name: string) => view.findAll("button").find(button => button.text() === name || button.attributes("aria-label") === name)!
test("message times render in every app locale", () => {
  const input = agentInput({ state: "delivered", deliveredAt: "2026-10-06T12:33:00Z" })
  const snapshot = agentSnapshot(); snapshot.inputs = [input]
  try {
    for (const locale of i18n.global.availableLocales) {
      i18n.global.locale.value = locale
      const view = mount(AgentConversation, { props: { snapshot, events: [agentEvent(1, "input", input)] }, global: { plugins: [i18n] } }); wrappers.push(view)
      expect(view.get("time").attributes("datetime")).toBe("2026-10-06T12:33:00Z")
      expect(view.text()).toContain("Fix the tests")
    }
  } finally { i18n.global.locale.value = "en-US" }
})
test("backlog shows a single item inline and folds multiple items behind a summary toggle", async () => {
  const single = mount(AgentBacklog, { props: { inputs: [agentInput()], canSteer: true, disabled: false }, global: { plugins: [i18n] } }); wrappers.push(single)
  expect(single.find("[data-backlog-toggle]").exists()).toBe(false)
  expect(single.findAll("li")).toHaveLength(1)
  expect(single.text()).toContain("Fix the tests")
  const view = mount(AgentBacklog, { props: { inputs: [agentInput(), agentInput({ id: "41", state: "failed" }), agentInput({ id: "42", state: "uncertain" }), agentInput({ id: "43", state: "delivered" })], canSteer: true, disabled: false }, global: { plugins: [i18n] } }); wrappers.push(view)
  expect(view.findAll("li")).toHaveLength(0)
  expect(view.get("[data-backlog-toggle]").text()).toContain("1 message queued")
  expect(view.get("[data-backlog-toggle]").text()).toContain("1 failed")
  expect(view.get("[data-backlog-toggle]").attributes("aria-expanded")).toBe("false")
  await view.get("[data-backlog-toggle]").trigger("click")
  expect(view.get("[data-backlog-toggle]").attributes("aria-expanded")).toBe("true")
  expect(view.findAll("li")).toHaveLength(2)
  await button(view, "Steer now").trigger("click"); expect(view.emitted("steer")).toEqual([["40"]])
  await button(view, "Withdraw").trigger("click"); expect(view.emitted("withdraw")).toEqual([["40"]])
  await button(view, "Retry delivery").trigger("click"); expect(view.emitted("retry")).toEqual([["41"]])
  expect(view.find('[data-input-id="42"]').exists()).toBe(false)
  await view.setProps({ canSteer: false }); expect(view.text()).not.toContain("Steer now")
})
test("an uncertain dispatch leaves the backlog but remains visible in the conversation", async () => {
  const dispatched = agentInput({ state: "dispatching", actualDelivery: "turn_start" })
  const uncertain = { ...dispatched, state: "uncertain" as const }
  const snapshot = agentSnapshot(); snapshot.inputs = [uncertain]
  const backlog = mount(AgentBacklog, { props: { inputs: [agentInput()], canSteer: false, disabled: false }, global: { plugins: [i18n] } }); wrappers.push(backlog)
  await backlog.setProps({ inputs: [uncertain] })
  expect(backlog.find("section").exists()).toBe(false)
  const conversation = mount(AgentConversation, { props: { snapshot, events: [agentEvent(1, "input", dispatched), agentEvent(2, "input", uncertain)] }, global: { plugins: [i18n] } }); wrappers.push(conversation)
  expect(conversation.get('[data-conversation-entry="input-40"]').text()).toContain("Delivery uncertain")
  expect(conversation.text()).toContain("Check the conversation before submitting again")
})
test("queued commands and native skill commands remain withdrawable without a steer action", async () => {
  const view = mount(AgentBacklog, { props: { inputs: [
    agentInput({ content: [{ type: "text", text: "/compact" }] }),
    agentInput({ id: "41", content: [{ type: "resource_link", uri: "file:///repo/app.ts", name: "app.ts" }, { type: "text", text: "/skill:review check this file" }] }),
  ], canSteer: true, disabled: false }, global: { plugins: [i18n] } }); wrappers.push(view)
  await view.get("[data-backlog-toggle]").trigger("click")
  expect(view.text()).not.toContain("Steer now")
  expect(view.findAll('[aria-label="Withdraw"]')).toHaveLength(2)
})
test("only pending permissions are actionable and an answer is recorded on its tool call with the winning actor", async () => {
  const first = agentPermission()
  const second = agentPermission({
    id: "61",
    request: {
      ...first.request,
      toolCall: { ...first.request.toolCall, toolCallId: "tool-2", kind: "execute", title: "Deploy staging", rawInput: { command: "wrangler deploy --env staging" } },
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "always", name: "Always allow deploy", kind: "allow_always" },
        { optionId: "deny", name: "Reject", kind: "reject_once" },
      ],
    },
  })
  const view = mount(AgentPermissions, { attachTo: document.body, props: { permissions: [first, second], disabled: false }, global: { plugins: [i18n] } }); wrappers.push(view)
  expect(view.get("section").classes()).toEqual(expect.arrayContaining(["max-h-[36dvh]", "overflow-y-auto"]))
  expect(view.findAll("[data-permission-id]")).toHaveLength(1)
  expect(view.get("[data-permission-queue]").text()).toBe("1 / 2")
  await view.get("[data-permission-next]").trigger("click")
  expect(view.get("[data-permission-queue]").text()).toBe("2 / 2")
  expect(view.get('[data-permission-id="61"]').text()).toContain("wrangler deploy --env staging")
  expect(view.find("[data-permission-more-allow]").exists()).toBe(true)
  await view.get("[data-permission-prev]").trigger("click")
  expect(view.get("[data-permission-queue]").text()).toBe("1 / 2")
  await button(view, "Allow once").trigger("click"); expect(view.emitted("respond")).toEqual([["60", "allow"]])
  const resolved = agentPermission({ state: "resolved", optionId: "deny", actor: { ...actor, userId: "Grace" } })
  await view.setProps({ permissions: [resolved, second] })
  expect(view.get('[data-permission-id="61"]').text()).toContain("wrangler deploy --env staging")
  expect(view.find("[data-permission-queue]").exists()).toBe(false)
  await view.setProps({ permissions: [resolved] })
  expect(view.find("section").exists()).toBe(false)
  const snapshot = agentSnapshot(); snapshot.permissions = [resolved]
  const conversation = mount(AgentConversation, { props: { snapshot, events: [agentEvent(1, "permission", agentPermission())] }, global: { plugins: [i18n] } }); wrappers.push(conversation)
  expect(conversation.get('[data-permission-id="60"]').text()).toContain("Run checks")
  expect(conversation.get('[data-permission-id="60"]').text()).toContain("Reject · Grace")
  expect(conversation.findAll("button").some(item => item.text() === "Reject")).toBe(false)
})
test("composer follows the running-turn send preference, falls back without steering, and protects IME composition", async () => {
  const location = { machine: { id: "10", name: "Host", local: true, online: true, desktop: false, workspaces: [], sessions: [], terminals: [] }, workspace: { id: "20", name: "Workspace", directories: [], sessions: [], terminals: [] } }
  const settings = mount(PreferencesSettings, { attachTo: document.body, global: { plugins: [i18n] } }); wrappers.push(settings)
  const view = mount(SessionComposer, { props: { location, modelValue: "Draft", activeTurn: true, canSteer: true }, global: { plugins: [i18n] } }); wrappers.push(view)
  await view.get("textarea").trigger("keydown", { key: "Enter", isComposing: true }); expect(view.emitted("submit")).toBeUndefined()
  await view.get("textarea").trigger("keydown", { key: "Enter", shiftKey: true }); expect(view.emitted("submit")).toBeUndefined()
  await view.get("textarea").trigger("keydown", { key: "Enter" }); expect(view.emitted("submit")).toEqual([["backlog"]])
  await selectOption(settings, "[data-running-send-setting]", "Steer now")
  await button(view, "Steer now").trigger("click"); expect(view.emitted("submit")?.at(-1)).toEqual(["steer"])
  await view.setProps({ canSteer: false }); await view.get("textarea").trigger("keydown", { key: "Enter" }); expect(view.emitted("submit")?.at(-1)).toEqual(["backlog"])
  expect((view.get("textarea").element as HTMLTextAreaElement).value).toBe("Draft")
  await view.setProps({ submitting: true }); await view.get("textarea").trigger("keydown", { key: "Enter" }); expect(view.emitted("submit")).toHaveLength(3)
})
test("an empty composer offers to cancel the active turn instead of sending", async () => {
  const location = { machine: { id: "10", name: "Host", local: true, online: true, desktop: false, workspaces: [], sessions: [], terminals: [] }, workspace: { id: "20", name: "Workspace", directories: [], sessions: [], terminals: [] } }
  const view = mount(SessionComposer, { props: { location, modelValue: "", activeTurn: true, canCancel: true }, global: { plugins: [i18n] } }); wrappers.push(view)
  await button(view, "Cancel turn").trigger("click"); expect(view.emitted("cancel")).toHaveLength(1)
  expect(view.find('[aria-label="Add to backlog"]').exists()).toBe(false)
  await view.setProps({ modelValue: "Next" })
  expect(view.find('[aria-label="Cancel turn"]').exists()).toBe(false)
  expect(view.get('[aria-label="Add to backlog"]').attributes("disabled")).toBeUndefined()
})


test("an active initial prompt shows progress while an unconfirmed steer still shows sending", () => {
  const initial = agentInput({ state: "dispatching", actualDelivery: "turn_start" })
  const steer = agentInput({ id: "41", state: "dispatching", requestedDelivery: "steer" })
  const snapshot = agentSnapshot(); snapshot.inputs = [initial, steer]
  const view = mount(AgentConversation, { props: { snapshot, events: [agentEvent(1, "input", initial), agentEvent(2, "input", steer)] }, global: { plugins: [i18n] } }); wrappers.push(view)
  expect(view.get('[data-conversation-entry="input-40"]').text()).toContain("In progress")
  expect(view.get('[data-conversation-entry="input-41"]').text()).toContain("Sending")
  expect(view.text()).not.toContain("Steered the turn")
})

test("a finished turn folds its work behind a duration and keeps the final answer visible", async () => {
  const update = (seq: number, value: Record<string, unknown>) => agentEvent(seq, "acp", { sessionId: "provider", update: value } as AgentEvent["payload"])
  const input = agentInput({ state: "delivered", turnId: "70", actualDelivery: "turn_start" })
  const turn = { id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state: "completed" as const, startedAt: "2026-10-06T20:30:00Z", endedAt: "2026-10-06T20:33:22Z" }
  const snapshot = agentSnapshot(); snapshot.inputs = [input]; snapshot.turns = [turn]
  const events = [agentEvent(1, "input", input), update(2, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Looking around" } }), update(3, { sessionUpdate: "tool_call", toolCallId: "t1", title: "pnpm test", kind: "execute", status: "completed" }), update(4, { sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit a.ts", kind: "edit", status: "completed", locations: [{ path: "a.ts" }] }), update(5, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixed `a.ts`." } }), agentEvent(6, "turn", turn)]
  const view = mount(AgentConversation, { props: { snapshot, events }, global: { plugins: [i18n] } }); wrappers.push(view)
  expect(view.text()).toContain("Worked for 3m 22s")
  expect(view.text()).toContain("Ran 1 command · Edited 1 file")
  expect(view.get(".ui-markdown code").text()).toBe("a.ts")
  expect(view.text()).not.toContain("Looking around")
  expect(view.text()).not.toContain("Turn completed")
  await button(view, "Worked for 3m 22s").trigger("click")
  expect(view.text()).toContain("Looking around")
  expect(view.text()).not.toContain("pnpm test")
  await view.get("[data-activity-trigger]").trigger("click")
  expect(view.text()).toContain("pnpm test")
})

test("only a new Session offers its context, and an existing directory Session is labelled as such", async () => {
  const machine = { id: "10", name: "Host", local: true, online: true, desktop: false, workspaces: [], sessions: [], terminals: [] }
  const workspace = { id: "20", name: "Workspace", directories: [], sessions: [], terminals: [] }
  const fresh = mount(SessionComposer, { attachTo: document.body, props: { location: { machine, workspace }, showTarget: true, context: "worktree" }, global: { plugins: [i18n] } }); wrappers.push(fresh)
  const checkbox = fresh.get('[role="checkbox"][aria-label="New worktree"]')
  expect(checkbox.attributes("aria-checked")).toBe("true")
  await checkbox.trigger("click")
  await flushPromises()
  expect(fresh.emitted("update:context")).toEqual([["directory"]])
  const worktree = { id: "31", directories: [{ path: "/code/web" }], terminals: [] }
  const existing = mount(SessionComposer, { props: { location: { machine, workspace, worktree, session: { id: "30", context: "directory" } } }, global: { plugins: [i18n], stubs: { RouterLink: { template: "<a><slot /></a>" } } } }); wrappers.push(existing)
  expect(existing.find('[role="checkbox"]').exists()).toBe(false)
  expect(existing.text()).toContain("Working directory")
})
