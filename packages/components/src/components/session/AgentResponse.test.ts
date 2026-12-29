import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { defineComponent, h, onMounted, onUnmounted, ref, type PropType } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { hasLaterHistoryKey } from "../../composables/useConversationViewport.ts"
import type { ConversationResponse, ConversationStep, ConversationTool } from "../../services/agent-conversation.ts"
import { pendingPreviewLocate } from "../../stores/previews.ts"
import { agentElicitation, agentInput, agentPermission } from "../../test/agent.ts"
import AgentResponse from "./AgentResponse.vue"
import AgentConversation from "./AgentConversation.vue"

const wrappers: VueWrapper[] = []
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  pendingPreviewLocate.value = null
  vi.unstubAllGlobals()
})

const contentStub = defineComponent({
  name: "AgentContent",
  props: { content: { type: Array as PropType<{ type: string; text?: string }[]>, required: true }, final: Boolean },
  setup: props => () => h("div", { "data-content": "", "data-final": String(props.final) }, props.content.map(block => block.text ?? "").join("")),
})

function message(id: string, role: "assistant" | "thought", text = id): ConversationStep {
  return { id, kind: "message", role, content: [{ type: "text", text }] }
}

function tool(id: string, overrides: Partial<ConversationTool> = {}): Extract<ConversationStep, { kind: "tool" }> {
  return { id, kind: "tool", tool: { toolCallId: id, title: id, kind: "read", status: "completed", rawInput: `Input for ${id}`, ...overrides } }
}

function response(steps: ConversationStep[], live = true): ConversationResponse {
  return {
    id: "response-1", kind: "response", turnId: "70", live, last: true, steps,
    turn: { id: "70", state: live ? "running" : "completed", startedAt: "2026-10-30T12:00:00Z" },
  }
}

function render(value: ConversationResponse) {
  const wrapper = mount(AgentResponse, {
    props: { response: value },
    global: {
      plugins: [i18n],
      stubs: {
        AgentContent: contentStub,
        AgentElicitation: { props: ["elicitation"], template: '<div data-question>{{ elicitation.request.message }}</div>' },
      },
    },
  })
  wrappers.push(wrapper)
  return wrapper
}

test("consecutive tools and thoughts collapse together, while messages, plans, and questions separate groups", async () => {
  const view = render(response([
    tool("read-1"), message("thought-1", "thought"), tool("read-2"),
    message("body", "assistant", "Here is the progress update."),
    message("thought-2", "thought"), message("thought-3", "thought"),
    { id: "plan", kind: "plan", entries: [{ content: "Verify the result", status: "pending" }] },
    tool("read-3"), tool("read-4"),
    { id: "question", kind: "elicitation", elicitation: agentElicitation() },
    message("thought-4", "thought"), tool("read-5"),
  ]))
  await flushPromises()

  expect(view.findAll("[data-activity-group]").map(group => group.attributes("data-activity-group"))).toEqual(["read-1", "thought-2", "read-3", "thought-4"])
  expect(view.get('[data-activity-group="read-1"] [data-activity-trigger]').text()).toBe("2 tool calls · 1 thought")
  expect(view.findAll("[data-activity-trigger]").every(trigger => trigger.attributes("aria-expanded") === "false")).toBe(true)
  expect(view.get('[data-conversation-entry="body"]').text()).toBe("Here is the progress update.")
  expect(view.get('[data-conversation-entry="plan"]').text()).toContain("Verify the result")
  expect(view.get("[data-question]").text()).toBe("Choose the deployment target.")
  expect(view.find('[data-conversation-entry="thought-1"]').exists()).toBe(false)
})

test("opening a group reveals thoughts in order and preserves each tool's detail disclosure", async () => {
  const view = render(response([message("thought-a", "thought", "Inspect the files."), tool("read-a"), message("thought-b", "thought", "Compare the results.")]))
  await view.get("[data-activity-trigger]").trigger("click")
  await flushPromises()

  expect(view.get("[data-activity-trigger]").attributes("aria-expanded")).toBe("true")
  expect(view.findAll("[data-conversation-entry]").map(entry => entry.attributes("data-conversation-entry"))).toEqual(["thought-a", "read-a", "thought-b"])
  expect(view.text()).toContain("Inspect the files.")
  expect(view.text()).toContain("Compare the results.")
  expect(view.text()).not.toContain("Input for read-a")
  await view.get('[data-conversation-entry="read-a"] button').trigger("click")
  expect(view.text()).toContain("Input for read-a")
  await view.get("[data-activity-trigger]").trigger("click")
  expect(view.text()).not.toContain("Inspect the files.")
})

test("streamed content and appended steps preserve the group's chosen expansion state", async () => {
  const initial = response([message("thought", "thought", "Checking"), tool("read")])
  const view = render(initial)
  await view.get("[data-activity-trigger]").trigger("click")
  const group = view.get("[data-activity-group]").element
  const expanded = response([message("thought", "thought", "Checking the updated files."), tool("read"), tool("search", { kind: "search" })])
  await view.setProps({ response: expanded })

  expect(view.get("[data-activity-group]").element).toBe(group)
  expect(view.get("[data-activity-trigger]").attributes("aria-expanded")).toBe("true")
  expect(view.text()).toContain("Checking the updated files.")
  expect(view.get("[data-activity-trigger]").text()).toBe("2 tool calls · 1 thought")
  await view.get("[data-activity-trigger]").trigger("click")
  await view.setProps({ response: response([...expanded.steps, tool("another-read")]) })
  expect(view.get("[data-activity-trigger]").attributes("aria-expanded")).toBe("false")
  expect(view.get("[data-activity-trigger]").text()).toBe("3 tool calls · 1 thought")
})

test.each([false, true])("a finished live response keeps the answer visible and stops stale running indicators (truncated: %s)", async truncatedEnd => {
  const steps = [message("thought", "thought"), tool("running", { status: "in_progress" })]
  const view = render({ ...response(steps), truncatedEnd })
  expect(view.find('[data-activity-trigger] [aria-label="Running"]').exists()).toBe(true)
  await view.setProps({ response: response([...steps, message("answer", "assistant", "All done.")], false) })

  expect(view.get('[data-conversation-entry="answer"]').text()).toBe("All done.")
  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("false")
  await view.get("[data-turn-work]").trigger("click")
  expect(view.find('[data-activity-trigger] [aria-label="Running"]').exists()).toBe(false)
  await view.get("[data-activity-trigger]").trigger("click")
  expect(view.find('[aria-label="Running"]').exists()).toBe(false)
})

test("a search anchor opens a collapsed assistant message and follows a new anchor", async () => {
  const view = render(response([message("message-1", "assistant", "Earlier answer"), tool("read"), message("message-9", "assistant", "Final answer")], false))
  await flushPromises()
  expect(view.find('[data-conversation-entry="message-1"]').exists()).toBe(false)
  await view.setProps({ locateEntry: "message-1" })
  await flushPromises()
  expect(view.get('[data-conversation-entry="message-1"]').text()).toBe("Earlier answer")
  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("true")
  await view.setProps({ locateEntry: "message-9" })
  expect(view.get('[data-conversation-entry="message-9"]').text()).toBe("Final answer")
})

test.each([false, true])("a tool-ending response exposes its progress and final output after completion (initially live: %s)", async initiallyLive => {
  const steps = [
    tool("earlier-read"), message("earlier-thought", "thought"),
    message("progress", "assistant", "The changes are ready. Checking the result."),
    tool("read"), tool("result", { status: "in_progress", rawOutput: "All checks passed." }),
  ]
  const view = render(response(steps, initiallyLive))
  if (initiallyLive) {
    expect(view.get('[data-activity-group="read"] [data-activity-trigger]').attributes("aria-expanded")).toBe("false")
    expect(view.find('[aria-label="Running"]').exists()).toBe(true)
    await view.setProps({ response: response(steps, false) })
  }
  await flushPromises()

  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("true")
  expect(view.get('[data-conversation-entry="progress"]').text()).toBe("The changes are ready. Checking the result.")
  expect(view.get('[data-activity-group="earlier-read"] [data-activity-trigger]').attributes("aria-expanded")).toBe("false")
  expect(view.get('[data-activity-group="read"] [data-activity-trigger]').attributes("aria-expanded")).toBe("true")
  expect(view.get('[data-conversation-entry="read"] button').attributes("aria-expanded")).toBe("false")
  expect(view.text()).not.toContain("Input for read")
  expect(view.get('[data-conversation-entry="result"] button').attributes("aria-expanded")).toBe("true")
  expect(view.text()).toContain("All checks passed.")
  expect(view.find('[aria-label="Running"]').exists()).toBe(false)
})

test("a history page ending inside a tool group only opens the final result once its turn end is loaded", async () => {
  const turn = { id: "70", state: "completed" as const }
  const tools = [tool("read"), tool("result", { rawOutput: "Export rows" })].map(step => ({ ...step, turnId: turn.id }))
  const view = mount(AgentConversation, {
    props: { turns: [turn], projection: tools },
    global: { plugins: [i18n], provide: { [hasLaterHistoryKey]: ref(true) } },
  })
  wrappers.push(view)
  await flushPromises()
  expect(view.get("[data-activity-trigger]").attributes("aria-expanded")).toBe("false")
  expect(view.text()).not.toContain("Export rows")

  await view.setProps({ projection: [...tools, { kind: "turn", id: "turn-70", turn }] })
  await flushPromises()
  expect(view.get("[data-activity-trigger]").attributes("aria-expanded")).toBe("true")
  expect(view.text()).toContain("Export rows")
})

test("paging through progress to the final answer keeps visible work mounted", async () => {
  const steps = [message("progress", "assistant"), tool("read")]
  const view = render({ ...response(steps, false), truncatedEnd: true })
  await flushPromises()
  const progress = view.get('[data-conversation-entry="progress"]').element
  const read = view.get('[data-conversation-entry="read"]').element

  const more = [...steps, message("update", "assistant")]
  await view.setProps({ response: { ...response(more, false), truncatedEnd: true } })
  expect(view.get('[data-conversation-entry="progress"]').element).toBe(progress)
  const update = view.get('[data-conversation-entry="update"]').element
  const spacing = update.querySelector('[data-content]')!.className

  await view.setProps({ response: response([...more, message("answer", "assistant")], false) })
  await flushPromises()
  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("true")
  expect(view.get('[data-conversation-entry="progress"]').element).toBe(progress)
  expect(view.get('[data-conversation-entry="read"]').element).toBe(read)
  expect(view.get('[data-conversation-entry="update"]').element).toBe(update)
  expect(update.querySelector('[data-content]')!.className).toBe(spacing)
  expect(view.get('[data-conversation-entry="answer"]').text()).toBe("answer")
})

test("paging to the final answer respects work the reader already collapsed", async () => {
  const steps = [message("progress", "assistant"), tool("read")]
  const view = render({ ...response(steps, false), truncatedEnd: true })
  await view.get("[data-turn-work]").trigger("click")
  await view.setProps({ response: response([...steps, message("answer", "assistant")], false) })
  await flushPromises()

  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("false")
  expect(view.find('[data-conversation-entry="progress"]').exists()).toBe(false)
  expect(view.get('[data-conversation-entry="answer"]').text()).toBe("answer")
})

test("a completed response containing only one tool exposes its output without a click", async () => {
  const view = render(response([tool("result", { rawOutput: "Created report.md" })], false))
  await flushPromises()

  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("true")
  expect(view.find("[data-activity-group]").exists()).toBe(false)
  expect(view.get('[data-conversation-entry="result"] button').attributes("aria-expanded")).toBe("true")
  expect(view.text()).toContain("Created report.md")
})

test("a completed title-only tool stays visible without an empty details panel", async () => {
  const view = render(response([tool("Finished checks", { rawInput: undefined })], false))
  await flushPromises()

  const entry = view.get('[data-conversation-entry="Finished checks"]')
  expect(entry.text()).toBe("Finished checks")
  expect(entry.get("button").attributes("aria-expanded")).toBe("false")
  expect(entry.get("button").attributes("disabled")).toBeDefined()
  expect(entry.find(`[id="${entry.get("button").attributes("aria-controls")}"]`).exists()).toBe(false)
})

test("a completed response without a final answer keeps its earlier message and plan visible", async () => {
  const view = render(response([
    message("progress", "assistant", "Here is the plan."),
    { id: "plan", kind: "plan", entries: [{ content: "Verify the result", status: "completed" }] },
  ], false))
  await flushPromises()

  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("true")
  expect(view.get('[data-conversation-entry="progress"]').text()).toBe("Here is the plan.")
  expect(view.get('[data-conversation-entry="plan"]').text()).toContain("Verify the result")
})

test("tool-ending responses preserve explicit collapse choices across completed-state updates", async () => {
  const completed = (output: string) => response([
    message("progress", "assistant", "Checking the result."),
    tool("read"), tool("result", { rawOutput: output }),
  ], false)
  const view = render(completed("Initial result"))
  await flushPromises()

  await view.get('[data-conversation-entry="result"] button').trigger("click")
  await view.setProps({ response: completed("Updated result") })
  expect(view.get('[data-conversation-entry="result"] button').attributes("aria-expanded")).toBe("false")
  expect(view.text()).not.toContain("Updated result")

  await view.get("[data-activity-trigger]").trigger("click")
  await view.setProps({ response: completed("Another result") })
  expect(view.get("[data-activity-trigger]").attributes("aria-expanded")).toBe("false")
  expect(view.find('[data-conversation-entry="result"]').exists()).toBe(false)

  await view.get("[data-turn-work]").trigger("click")
  await view.setProps({ response: completed("Final result") })
  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("false")
  expect(view.find('[data-conversation-entry="progress"]').exists()).toBe(false)
  expect(view.find("[data-activity-trigger]").exists()).toBe(false)
})

test("collapsed activity shows pending approval without promoting tool failures", () => {
  const pending = tool("approve")
  pending.permission = agentPermission()
  const view = render(response([pending, tool("failed", { status: "failed" })]))

  expect(view.get("[data-activity-trigger]").attributes("aria-expanded")).toBe("false")
  expect(view.get("[data-activity-trigger]").text()).toContain("Awaiting approval")
  expect(view.get("[data-activity-trigger]").text()).not.toContain("Failed")
  expect(view.find('[data-conversation-entry="failed"]').exists()).toBe(false)
})

test.each([true, false])("locating a thought diagram opens its response and group (entry ID: %s)", async withEntryId => {
  const code = "graph TD\nA --> B"
  const completed = response([
    tool("read"), message("diagram", "thought", `\`\`\`mermaid\n${code}\n\`\`\``),
    message("progress", "assistant"), tool("other-read"), message("other-thought", "thought"),
    message("answer", "assistant"),
  ], false)
  const viewport = document.createElement("div")
  viewport.dataset.sessionScrollViewport = ""
  document.body.appendChild(viewport)
  const laterInputs = Array.from({ length: 24 }, (_, i) => ({
    id: `input-${i}`, kind: "input" as const, input: agentInput({ id: String(i) }),
  }))
  const view = mount(AgentConversation, {
    attachTo: viewport,
    props: {
      sessionId: "30",
      projection: [...completed.steps.map(step => ({ ...step, turnId: "70" })), ...laterInputs],
      turns: [completed.turn!],
    },
    global: { plugins: [i18n], stubs: { AgentContent: contentStub, AgentUserMessage: true } },
  })
  wrappers.push(view)
  expect(view.findComponent(AgentResponse).exists()).toBe(false)
  pendingPreviewLocate.value = { id: 1, sessionId: "another-session", content: code }
  await flushPromises()
  expect(view.findComponent(AgentResponse).exists()).toBe(false)

  pendingPreviewLocate.value = { id: 2, sessionId: "30", content: code, ...(withEntryId ? { entryId: "diagram" } : {}) }
  await flushPromises()

  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("true")
  expect(view.get('[data-activity-group="read"] [data-activity-trigger]').attributes("aria-expanded")).toBe("true")
  expect(view.get('[data-conversation-entry="diagram"]').text()).toContain(code)
  expect(view.get('[data-activity-group="other-read"] [data-activity-trigger]').attributes("aria-expanded")).toBe("false")
})

test("isolated tools and thoughts keep their existing disclosure controls", async () => {
  const view = render(response([tool("single-tool"), message("body", "assistant"), message("single-thought", "thought", "Single thought details")]))
  expect(view.find("[data-activity-group]").exists()).toBe(false)
  expect(view.get('[data-conversation-entry="single-tool"]').text()).toContain("single-tool")
  expect(view.get('[data-conversation-entry="single-thought"] button').text()).toBe("Thinking")
  expect(view.text()).not.toContain("Single thought details")
  await view.get('[data-conversation-entry="single-thought"] button').trigger("click")
  expect(view.text()).toContain("Single thought details")
})

test("only the last response step remains streaming, including thoughts at group boundaries", async () => {
  const view = render(response([
    tool("first-tool"), message("earlier-thought", "thought"),
    message("body", "assistant"),
    tool("last-tool"), message("last-thought", "thought"),
  ]))
  for (const trigger of view.findAll("[data-activity-trigger]")) await trigger.trigger("click")

  expect(view.get('[data-conversation-entry="earlier-thought"] [data-content]').attributes("data-final")).toBe("true")
  expect(view.get('[data-conversation-entry="body"] [data-content]').attributes("data-final")).toBe("true")
  expect(view.get('[data-conversation-entry="last-thought"] [data-content]').attributes("data-final")).toBe("false")
})

test.each([false, true])("remote operations remain visible between folded activities and after the final answer (initially live: %s)", async initiallyLive => {
  const remote = tool("remote", {
    title: "mcp.deskfleet.deskfleet_remote_mcp_call",
    rawInput: { server: "deskfleet", tool: "deskfleet_remote_mcp_call", arguments: { machineId: "target", serverId: "auv", name: "invoke", arguments: { command_id: "input.click", inputs: { x: 20, y: 30 } } } },
  })
  const steps = [
    tool("read-before"), message("thought-before", "thought"),
    remote,
    tool("read-after"), message("thought-after", "thought"),
  ]
  const completed = response([...steps, message("answer", "assistant", "The remote operation finished.")], false)
  const view = render(initiallyLive ? response(steps) : completed)
  await flushPromises()

  expect(view.get('[data-conversation-entry="remote"] [data-remote-mcp-card]').text()).toContain("input.click")
  expect(view.findAll("[data-activity-group]").map(group => group.attributes("data-activity-group"))).toEqual(["read-before", "read-after"])
  expect(view.findAll("[data-activity-trigger]").every(trigger => trigger.attributes("aria-expanded") === "false")).toBe(true)

  if (initiallyLive) await view.setProps({ response: completed })
  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("true")
  expect(view.find('[data-conversation-entry="remote"] [data-remote-mcp-card]').exists()).toBe(true)
  expect(view.get('[data-conversation-entry="answer"]').text()).toBe("The remote operation finished.")

  await view.get("[data-turn-work]").trigger("click")
  await view.setProps({ response: { ...completed, endedAt: "2026-10-30T12:01:00Z" } })
  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("false")
  expect(view.find("[data-remote-mcp-card]").exists()).toBe(false)
  expect(view.get('[data-conversation-entry="answer"]').text()).toBe("The remote operation finished.")
})

test("collapsing a stuck disclosure aligns scroll and skips the close animation", async () => {
  const viewport = Object.assign(document.createElement("div"), { scrollTop: 900 })
  viewport.dataset.sessionScrollViewport = ""
  const view = render(response([tool("read-1"), message("thought-1", "thought")]))
  viewport.append(view.element)
  document.body.append(viewport)
  try {
    const trigger = view.get("[data-activity-trigger]")
    const group = view.get<HTMLElement>("[data-activity-group]").element
    const header = trigger.element.parentElement!
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === viewport) return new DOMRect(0, 100, 600, 500)
      if (this === group) return new DOMRect(0, 400 - viewport.scrollTop, 600, 32)
      if (this === header) return new DOMRect(0, 100, 600, 32)
      return new DOMRect(0, 0, 600, 200)
    })
    await trigger.trigger("click")
    await flushPromises()

    await trigger.trigger("click")
    await flushPromises()
    // SessionStickyHeader waits two animation frames after collapse before aligning scroll.
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    expect(viewport.scrollTop).toBe(300)
    expect(view.find('[data-conversation-entry="thought-1"]').exists()).toBe(false)
  } finally {
    viewport.remove()
    vi.restoreAllMocks()
  }
})

function createTrackingContentStub() {
  const mounted: string[] = []
  const unmounted: string[] = []
  const stub = defineComponent({
    name: "AgentContent",
    props: {
      content: { type: Array as PropType<{ type: string; text?: string }[]>, required: true },
      disclosureId: String,
      final: Boolean,
    },
    setup(props) {
      onMounted(() => mounted.push(props.disclosureId ?? ""))
      onUnmounted(() => unmounted.push(props.disclosureId ?? ""))
      return () => h("div", { "data-content": "", "data-final": String(props.final) }, props.content.map(block => block.text ?? "").join(""))
    },
  })
  return { stub, mounted, unmounted }
}

test("completing a streaming response preserves the mounted AgentContent node across completion and work toggles", async () => {
  const { stub, mounted, unmounted } = createTrackingContentStub()
  const steps = [
    message("thought-1", "thought", "Checking files"),
    tool("read-1"),
    message("answer-1", "assistant", "Streaming final answer"),
  ]
  const view = mount(AgentResponse, {
    props: { response: response(steps, true) },
    global: { plugins: [i18n], stubs: { AgentContent: stub } },
  })
  wrappers.push(view)
  await flushPromises()

  const contentElBefore = view.get('[data-conversation-entry="answer-1"] [data-content]').element
  expect(contentElBefore.getAttribute("data-final")).toBe("false")
  expect(mounted).toEqual(["answer-1"])
  expect(unmounted).toEqual([])

  await view.setProps({ response: response(steps, false) })
  await flushPromises()

  const contentElAfter = view.get('[data-conversation-entry="answer-1"] [data-content]').element
  expect(contentElAfter).toBe(contentElBefore)
  expect(contentElAfter.getAttribute("data-final")).toBe("true")
  expect(mounted).toEqual(["answer-1"])
  expect(unmounted).toEqual([])
  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("false")
  expect(view.find("[data-activity-group]").exists()).toBe(false)

  await view.get("[data-turn-work]").trigger("click")
  await flushPromises()
  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("true")
  expect(view.find("[data-activity-group]").exists()).toBe(true)
  expect(view.get('[data-conversation-entry="answer-1"] [data-content]').element).toBe(contentElBefore)

  await view.get("[data-turn-work]").trigger("click")
  await flushPromises()
  expect(view.get("[data-turn-work]").attributes("aria-expanded")).toBe("false")
  expect(view.find("[data-activity-group]").exists()).toBe(false)
  expect(view.get('[data-conversation-entry="answer-1"] [data-content]').element).toBe(contentElBefore)
  expect(mounted).toEqual(["answer-1"])
  expect(unmounted).toEqual([])
})

test("progress assistant messages stay mounted when followed by tool calls, and the final answer stays mounted on completion", async () => {
  const { stub, mounted, unmounted } = createTrackingContentStub()
  const initialSteps = [message("thought-1", "thought"), message("progress-1", "assistant", "Inspecting first")]
  const view = mount(AgentResponse, {
    props: { response: response(initialSteps, true) },
    global: { plugins: [i18n], stubs: { AgentContent: stub } },
  })
  wrappers.push(view)
  await flushPromises()

  const progressEl = view.get('[data-conversation-entry="progress-1"] [data-content]').element
  expect(progressEl.getAttribute("data-final")).toBe("false")

  const spacing = progressEl.className
  const withTool = [...initialSteps, tool("read-1")]
  await view.setProps({ response: response(withTool, true) })
  await flushPromises()

  expect(view.get('[data-conversation-entry="progress-1"] [data-content]').element).toBe(progressEl)
  expect(progressEl.getAttribute("data-final")).toBe("true")
  expect(progressEl.className).toBe(spacing)
  expect(unmounted).toEqual([])

  const withFinal = [...withTool, message("answer-1", "assistant", "Completed answer")]
  await view.setProps({ response: response(withFinal, true) })
  await flushPromises()

  const answerEl = view.get('[data-conversation-entry="answer-1"] [data-content]').element
  expect(view.get('[data-conversation-entry="progress-1"] [data-content]').element).toBe(progressEl)
  expect(answerEl.getAttribute("data-final")).toBe("false")
  expect(mounted).toEqual(["progress-1", "answer-1"])
  expect(unmounted).toEqual([])

  await view.setProps({ response: response(withFinal, false) })
  await flushPromises()

  expect(view.get('[data-conversation-entry="answer-1"] [data-content]').element).toBe(answerEl)
  expect(answerEl.getAttribute("data-final")).toBe("true")
  expect(view.find('[data-conversation-entry="progress-1"]').exists()).toBe(false)
  expect(mounted).toEqual(["progress-1", "answer-1"])
  expect(unmounted).toEqual(["progress-1"])
})

test("a single-message response without duration preserves its mounted AgentContent node on completion", async () => {
  const { stub, mounted, unmounted } = createTrackingContentStub()
  const steps = [message("only-answer", "assistant", "Direct reply")]
  const liveOnly: ConversationResponse = {
    id: "response-only", kind: "response", turnId: "71", live: true, last: true, steps,
    turn: { id: "71", state: "running" },
  }
  const view = mount(AgentResponse, {
    props: { response: liveOnly },
    global: { plugins: [i18n], stubs: { AgentContent: stub } },
  })
  wrappers.push(view)
  await flushPromises()

  const contentEl = view.get('[data-conversation-entry="only-answer"] [data-content]').element
  expect(contentEl.getAttribute("data-final")).toBe("false")

  await view.setProps({
    response: { ...liveOnly, live: false, turn: { id: "71", state: "completed" } },
  })
  await flushPromises()

  expect(view.get('[data-conversation-entry="only-answer"] [data-content]').element).toBe(contentEl)
  expect(contentEl.getAttribute("data-final")).toBe("true")
  expect(view.find("[data-turn-work]").exists()).toBe(false)
  expect(mounted).toEqual(["only-answer"])
  expect(unmounted).toEqual([])
})
