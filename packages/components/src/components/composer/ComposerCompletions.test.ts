import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { defineComponent } from "vue"
import type { AgentConfiguration } from "@deskfleet/client/agent-configuration"
import type { ComposerReferenceResult } from "@deskfleet/protocol/composer-reference"
import { i18n } from "../../i18n/index.ts"
import { RUNNING_SEND_BEHAVIOR_STORAGE_KEY } from "../../composables/useRunningSendBehavior.ts"
import type { ComposerMention } from "../../services/composer-mentions.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import type { WorkspaceLocation } from "../../stores/fleet.ts"
import { PROMPT_SNIPPETS_STORAGE_KEY } from "../../stores/prompt-snippets.ts"
import SessionComposer from "./SessionComposer.vue"

let pinia: ReturnType<typeof createPinia> | undefined
const wrappers: VueWrapper[] = []
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  if (pinia) disposePinia(pinia)
  pinia = undefined
  localStorage.removeItem(RUNNING_SEND_BEHAVIOR_STORAGE_KEY)
  localStorage.removeItem(PROMPT_SNIPPETS_STORAGE_KEY)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const location: WorkspaceLocation = {
  machine: { id: "local-daemon", name: "Host", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] },
  workspace: { id: "1", name: "DeskFleet", directories: [{ path: "/repo" }], sessions: [], terminals: [] },
}
const fileResult: ComposerReferenceResult = { items: [{ name: "README.md", description: "/repo/README.md", reference: { kind: "file", originId: "origin", workspaceId: "1", directoryIndex: 0, sourceDirectory: "/repo", relativePath: "README.md" } }], truncated: false }
const sessionResult: ComposerReferenceResult = { items: [{ name: "Earlier design", description: "Archived session", archived: true, reference: { kind: "session", originId: "origin", workspaceId: "1", sessionId: "30" } }], truncated: false }

function fixture(configuration?: AgentConfiguration, initial?: { draft?: string; mentions?: ComposerMention[] }) {
  vi.useFakeTimers()
  pinia = createPinia()
  setActivePinia(pinia)
  const agents = useAgentSessionsStore()
  const search = vi.spyOn(agents, "composerReferences").mockImplementation(async params => params.kind === "file" ? fileResult : sessionResult)
  const discover = vi.fn()
  const selector = defineComponent({
    emits: ["configuration"],
    setup(_, { emit, expose }) {
      expose({ discover: async () => { discover(); emit("configuration", configuration ? structuredClone(configuration) : null) } })
      return () => null
    },
  })
  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: { location, modelValue: initial?.draft ?? "", mentions: initial?.mentions ?? [], canSteer: true,
      "onUpdate:modelValue": (value: string) => { void wrapper.setProps({ modelValue: value }) },
      "onUpdate:mentions": (mentions: ComposerMention[]) => { void wrapper.setProps({ mentions }) },
    },
    global: { plugins: [pinia, i18n], stubs: { AgentConfigurationSelector: selector } },
  })
  wrappers.push(wrapper)
  const textarea = wrapper.get<HTMLTextAreaElement>("textarea")
  async function type(value: string, caret = value.length): Promise<void> {
    await textarea.trigger("focus")
    textarea.element.value = value
    textarea.element.setSelectionRange(caret, caret)
    await textarea.trigger("input")
    await vi.advanceTimersByTimeAsync(151)
    await flushPromises()
  }
  return { wrapper, textarea, type, search, discover }
}

test("@ completions group files and sessions; keyboard selection records a reference, and removing its chip removes its token", async () => {
  const { wrapper, textarea, type, search } = fixture()
  await type("Read @")
  expect(search).toHaveBeenCalledWith({ workspaceId: "1", kind: "file", query: "", limit: 12 })
  expect(wrapper.get('[role="group"][aria-label="Files"]').text()).toContain("README.md")
  expect(wrapper.get('[role="group"][aria-label="Sessions"]').text()).toContain("Earlier design")
  await textarea.trigger("keydown", { key: "ArrowDown" })
  await textarea.trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(wrapper.emitted("submit")).toBeUndefined()
  expect(wrapper.props("modelValue")).toBe("Read @Earlier design ")
  expect(wrapper.props("mentions")?.[0]?.reference).toEqual(sessionResult.items[0]!.reference)
  expect(wrapper.find("[data-composer-completions]").exists()).toBe(false)
  await wrapper.get('[data-mention-kind="session"] button').trigger("click")
  expect(wrapper.props("modelValue")).toBe("Read  ")
  expect(wrapper.props("mentions")).toEqual([])
})

test("editing a selected token removes its reference, Escape preserves literal text, and IME Enter never submits", async () => {
  const { wrapper, textarea, type } = fixture()
  await type("Read @")
  await textarea.trigger("keydown", { key: "Tab" })
  await flushPromises()
  expect(wrapper.props("mentions")).toHaveLength(1)
  await type("Read @CHANGES.md ")
  expect(wrapper.props("mentions")).toEqual([])
  await type("Read @other")
  await textarea.trigger("keydown", { key: "Escape" })
  expect(wrapper.find("[data-composer-completions]").exists()).toBe(false)
  expect(wrapper.props("modelValue")).toBe("Read @other")
  await textarea.trigger("compositionstart")
  await textarea.trigger("keydown", { key: "Enter", isComposing: true })
  expect(wrapper.emitted("submit")).toBeUndefined()
})

test("late results from a previous query cannot replace current suggestions", async () => {
  const { wrapper, type, search } = fixture()
  let finish!: (value: ComposerReferenceResult) => void
  search.mockImplementation(params => params.query === "old"
    ? new Promise(resolve => { if (params.kind === "file") finish = resolve; else resolve({ items: [], truncated: false }) })
    : Promise.resolve(params.kind === "file" ? { ...fileResult, items: [{ ...fileResult.items[0]!, name: "new.ts", description: "/repo/new.ts" }] } : { items: [], truncated: false }))
  await type("@old")
  await type("@new")
  expect(wrapper.get("[data-composer-completions]").text()).toContain("new.ts")
  finish(fileResult)
  await flushPromises()
  expect(wrapper.get("[data-composer-completions]").text()).toContain("new.ts")
  expect(wrapper.get("[data-composer-completions]").text()).not.toContain("README.md")
  expect(wrapper.get("[data-composer-completions]").attributes("style")).toMatch(/max-height:/)
})

test.each([
  { draft: "日本語", afterEnter: "日本語", submits: 1 },
  { draft: "/確認", afterEnter: "/確認する ", submits: 0 },
])("IME confirmation after compositionend preserves the draft $draft", async ({ draft, afterEnter, submits }) => {
  const configuration: AgentConfiguration = {
    provider: { id: "test", name: "Test" }, models: null, modes: null, reasoningEfforts: null,
    commands: [{ name: "確認する", description: "Confirm" }], skills: [],
  }
  const { wrapper, textarea, type } = fixture(configuration)
  await type(draft)
  await textarea.trigger("compositionstart")
  await textarea.trigger("compositionend")
  await flushPromises()

  await textarea.trigger("keydown", { key: "Enter", keyCode: 229, isComposing: false })
  expect(wrapper.emitted("submit")).toBeUndefined()
  expect(wrapper.props("modelValue")).toBe(draft)

  await textarea.trigger("keydown", { key: "Enter", keyCode: 13 })
  expect(wrapper.props("modelValue")).toBe(afterEnter)
  expect(wrapper.emitted("submit") ?? []).toHaveLength(submits)
})

test("Enter waits for pending reference suggestions instead of submitting a literal query", async () => {
  const { wrapper, textarea, type, search } = fixture()
  let finish!: (value: ComposerReferenceResult) => void
  search.mockImplementation(params => params.kind === "file" ? new Promise(resolve => { finish = resolve }) : Promise.resolve({ items: [], truncated: false }))
  await type("Read @read")
  expect(wrapper.get('[role="listbox"]').attributes("aria-busy")).toBe("true")
  await textarea.trigger("keydown", { key: "Enter" })
  expect(wrapper.emitted("submit")).toBeUndefined()
  expect(wrapper.props("modelValue")).toBe("Read @read")
  finish(fileResult)
  await flushPromises()
  await textarea.trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(wrapper.props("modelValue")).toBe("Read @README.md ")
})

test("reopening provider completions discovers newly available commands without discovering on every keystroke", async () => {
  const configuration: AgentConfiguration = { provider: { id: "test", name: "Test" }, models: null, modes: null, reasoningEfforts: null, commands: [], skills: [] }
  const { wrapper, textarea, type, discover } = fixture(configuration)
  await type("/co")
  await type("/com")
  expect(discover).toHaveBeenCalledTimes(1)
  expect(wrapper.findAll('[data-completion-kind="command"]')).toHaveLength(0)
  await textarea.trigger("keydown", { key: "Escape" })
  configuration.commands = [{ name: "compact", description: "Compact context" }]
  await type("/co")
  expect(discover).toHaveBeenCalledTimes(2)
  expect(wrapper.get('[data-completion-kind="command"]').text()).toContain("/compact")
})

test("command and skill completion shares configuration discovery, limits slash skills to the beginning, and queues commands", async () => {
  localStorage.setItem(RUNNING_SEND_BEHAVIOR_STORAGE_KEY, "steer")
  const configuration: AgentConfiguration = {
    provider: { id: "test", name: "Test" }, models: null, modes: null, reasoningEfforts: null,
    commands: [{ name: "compact", description: "Compact context", inputHint: "Focus" }],
    skills: [{ id: "native", name: "native", description: "Native skill", invocation: "$native" }, { id: "review", name: "review", description: "Review code", invocation: "/skill:review" }],
  }
  const { wrapper, textarea, type, discover } = fixture(configuration)
  await wrapper.setProps({ activeTurn: true })
  await type("/co")
  expect(discover).toHaveBeenCalledTimes(1)
  expect(wrapper.get('[data-completion-kind="command"]').text()).toContain("/compact")
  await textarea.trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(wrapper.props("modelValue")).toBe("/compact ")
  expect(wrapper.find("button:has(.lucide-corner-down-right)").exists()).toBe(false)
  await wrapper.get('button[aria-label="Add to backlog"]').trigger("click")
  expect(wrapper.emitted("submit")?.at(-1)).toEqual(["backlog"])
  await type("Use $")
  expect(wrapper.findAll('[data-completion-kind="skill"]')).toHaveLength(1)
  expect(wrapper.get('[data-completion-kind="skill"]').text()).toContain("$native")
  await textarea.trigger("keydown", { key: "Tab" })
  await flushPromises()
  await wrapper.get('button[aria-label="Steer now"]:has(.lucide-corner-down-right)').trigger("click")
  expect(wrapper.emitted("submit")?.at(-1)).toEqual(["steer"])
  await type("$rev")
  await textarea.trigger("keydown", { key: "Tab" })
  await flushPromises()
  expect(wrapper.props("mentions")?.[0]?.reference).toMatchObject({ kind: "skill", invocation: "/skill:review", providerId: "test" })
  expect(wrapper.find("button:has(.lucide-corner-down-right)").exists()).toBe(false)
  await wrapper.get('button[aria-label="Add to backlog"]').trigger("click")
  expect(wrapper.emitted("submit")?.at(-1)).toEqual(["backlog"])
  await type("Continue with the tests")
  await wrapper.get('button[aria-label="Steer now"]:has(.lucide-corner-down-right)').trigger("click")
  expect(wrapper.emitted("submit")?.at(-1)).toEqual(["steer"])
})

test("registered prompt snippets expand inline without offering provider commands mid-message", async () => {
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "review", command: "review", description: "Review a diff", content: "Review the diff carefully." },
  ]))
  const configuration: AgentConfiguration = {
    provider: { id: "test", name: "Test" }, models: null, modes: null, reasoningEfforts: null,
    commands: [{ name: "review", description: "Provider review" }], skills: [],
  }
  const { wrapper, textarea, type } = fixture(configuration)
  await type("Please /rev")
  expect(wrapper.findAll('[data-completion-kind="command"]')).toHaveLength(0)
  expect(wrapper.get('[role="group"][aria-label="Prompt snippets"]').text()).toContain("Review a diff")
  await textarea.trigger("keydown", { key: "Tab" })
  await flushPromises()
  expect(wrapper.props("modelValue")).toBe("Please Review the diff carefully.")
  expect(wrapper.props("mentions")).toEqual([])
  expect(textarea.element.selectionStart).toBe("Please Review the diff carefully.".length)
  await type("Open /usr")
  expect(wrapper.find("[data-composer-completions]").exists()).toBe(false)
})

test("expanding a snippet before a reference keeps the mention aligned", async () => {
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "review", command: "review", description: "", content: "Review the diff carefully." },
  ]))
  const mentions: ComposerMention[] = [{ id: "file", start: 12, end: 22, token: "@README.md", reference: fileResult.items[0]!.reference }]
  const { wrapper, textarea, type } = fixture(undefined, { draft: "Please /rev @README.md", mentions })
  await type("Please /rev @README.md", 11)
  await textarea.trigger("keydown", { key: "Tab" })
  await flushPromises()
  expect(wrapper.props("modelValue")).toBe("Please Review the diff carefully. @README.md")
  expect(wrapper.props("mentions")).toEqual([{ ...mentions[0], start: 34, end: 44 }])
})

test("prompt snippets filter by description and insert their content", async () => {
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "audit", command: "security", description: "Audit the change", content: "Audit the change for vulnerabilities." },
  ]))
  const { wrapper, type } = fixture()
  await type("/aud")
  expect(wrapper.findAll('[data-completion-kind="command"]')).toHaveLength(0)
  expect(wrapper.get('[data-completion-kind="snippet"]').text()).toContain("/security")
  await wrapper.get('[data-completion-kind="snippet"]').trigger("click")
  await flushPromises()
  expect(wrapper.props("modelValue")).toBe("Audit the change for vulnerabilities.")
})

test("a snippet sharing a provider command name stays in its own group", async () => {
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "compact", command: "compact", description: "Custom compaction", content: "Summarize the current work." },
  ]))
  const configuration: AgentConfiguration = {
    provider: { id: "test", name: "Test" }, models: null, modes: null, reasoningEfforts: null,
    commands: [{ name: "compact", description: "Compact context" }], skills: [],
  }
  const { wrapper, type } = fixture(configuration)
  await type("/co")
  expect(wrapper.get('[role="group"][aria-label="Commands"]').text()).toContain("Compact context")
  expect(wrapper.get('[role="group"][aria-label="Prompt snippets"]').text()).toContain("Custom compaction")
  await wrapper.get('[data-completion-kind="snippet"]').trigger("click")
  await flushPromises()
  expect(wrapper.props("modelValue")).toBe("Summarize the current work.")
})

test("a Worker menu offers one DeskFleet entry even when the provider reports the same skill", async () => {
  const { wrapper, textarea, type } = fixture({ provider: { id: "agy", name: "Antigravity" }, models: null, modes: null, reasoningEfforts: null,
    skills: [{ id: "native", name: "i-have-adhd", invocation: "/i-have-adhd", description: "provider copy" }] })
  await type("$adhd")
  expect(wrapper.findAll('[role="option"]')).toHaveLength(1)
  expect(wrapper.get('[role="option"]').text()).not.toContain("provider copy")
  await textarea.trigger("keydown", { key: "Tab" })
  await flushPromises()
  expect(textarea.element.value).toBe("$i-have-adhd ")
  expect(wrapper.find("[data-composer-mentions]").exists()).toBe(false)
})
