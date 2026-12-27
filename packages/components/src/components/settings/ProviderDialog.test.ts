import { createPinia } from "pinia"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { AGENT_PROVIDER_TEMPLATES, type AgentProviderConfig, type AgentProviderTemplateId } from "@deskfleet/protocol/provider"
import { useTerminalsStore } from "../../stores/terminals.ts"
import { i18n } from "../../i18n/index.ts"
import ProviderDialog from "./ProviderDialog.vue"

let wrapper: VueWrapper | undefined
async function render(save = vi.fn().mockResolvedValue(undefined), initial?: AgentProviderConfig, test = vi.fn().mockResolvedValue({ agentName: "Claude Agent" }), shellEnvironmentDefault = true) {
  const pinia = createPinia()
  const probe = vi.fn().mockResolvedValue({ status: "missing", auth: "unknown", installable: true, loginAvailable: false })
  wrapper = mount(ProviderDialog, { attachTo: document.body, props: { save, test, initial, templates: [...AGENT_PROVIDER_TEMPLATES], machineName: "my-machine", shellEnvironmentDefault, probe, install: vi.fn(), login: vi.fn() }, global: { plugins: [pinia, i18n], stubs: { LiveTerminal: true, teleport: { inheritAttrs: false, template: "<slot />" } } } })
  await wrapper.vm.$nextTick()
  return { view: wrapper, save, test, probe, terminals: useTerminalsStore(pinia) }
}
const button = (view: VueWrapper, text: string) => view.findAll("button").find(value => value.text() === text)!
const pick = (view: VueWrapper, template: AgentProviderTemplateId) => view.get(`[data-provider-template-choice="${template}"]`).trigger("click")
const advancedOpen = (view: VueWrapper) => view.get("[data-provider-advanced] > button").attributes("aria-expanded") === "true"
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.useRealTimers(); i18n.global.locale.value = "en-US" })

test("chooses a template, leaves the binary default implicit, and preserves environment values", async () => {
  const { view, save } = await render()
  expect(view.findAll("[data-provider-template-choice]").map(choice => choice.attributes("data-provider-template-choice"))).toEqual(AGENT_PROVIDER_TEMPLATES.map(template => template.id))
  expect(view.text()).not.toContain("providers.templateDescription.")
  expect(view.find("form").exists()).toBe(false)
  await pick(view, "codex")
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe("codex")
  expect(advancedOpen(view)).toBe(false)
  await view.get("[data-provider-back]").trigger("click")
  await pick(view, "acp")
  expect(view.get("[data-provider-template]").text()).toBe("ACP on my-machine")
  expect((view.get('[name="provider-name"]').element as HTMLInputElement).value).toBe("ACP")
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe("acp-agent")
  await view.get('[name="provider-name"]').setValue("  My agent  ")
  await view.get('button[aria-expanded]').trigger("click")
  await vi.waitFor(() => expect(view.find('input[type="search"]').exists()).toBe(true))
  await view.get('input[type="search"]').setValue("deepseek")
  await view.get('[data-provider-icon-choice="deepseek"]').trigger("click")
  await button(view, "Add variable").trigger("click")
  await view.get('[aria-label="Environment variable 1 key"]').setValue("API_TOKEN")
  await view.get('[aria-label="Environment variable 1 value"]').setValue("  value=one  ")
  await view.get("form").trigger("submit")
  await flushPromises()
  expect(save).toHaveBeenCalledExactlyOnceWith({ template: "acp", name: "My agent", binaryPath: undefined, icon: "deepseek", inheritShellEnvironment: true, env: { API_TOKEN: "  value=one  " } })
  await vi.waitFor(() => expect(view.emitted("saved")).toEqual([[]]))
  expect(view.emitted("cancel")).toBeUndefined()
})

test.each([
  ["claude-code", "Claude Code", "claude", "claudecode"],
  ["cursor", "Cursor", "agent", "cursor"],
  ["grok", "Grok", "grok", "grok"],
  ["grok-unified", "Grok (Unified)", "grok", "grok"],
  ["pi", "Pi Coding Agent", "pi", "pi"],
  ["omp", "Oh My Pi", "omp", "pi"],
  ["deepseek-harness", "DeepSeek Harness", "dsh", "deepseek"],
  ["antigravity", "Antigravity", "agy", "antigravity"],
  ["codebuddy", "CodeBuddy Code", "codebuddy", "codebuddy"],
] as const)("the %s template defaults to its installed CLI and mark", async (template, name, binary, mark) => {
  const { view, save } = await render()
  await pick(view, template)
  expect((view.get('[name="provider-name"]').element as HTMLInputElement).value).toBe(name)
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe(binary)
  await vi.waitFor(() => expect(view.get("[data-provider-icon]").attributes("data-provider-icon")).toBe(mark))
  await view.get("form").trigger("submit")
  await flushPromises()
  expect(save).toHaveBeenCalledExactlyOnceWith({ template, name, binaryPath: undefined, icon: undefined, inheritShellEnvironment: true,
    env: template === "codebuddy" ? { CODEBUDDY_INTERNET_ENVIRONMENT: "public" } : {} })
})

test.each([
  ["internal", true, "internal"], ["public", false, "public"],
  ["ioa", false, "ioa"], ["selfhosted", false, "selfhosted"], ["cloudhosted", false, "cloudhosted"],
  [undefined, false, "public"], ["", false, "public"],
] as const)("restores CodeBuddy region %s without changing an explicit account region", async (region, checked, effectiveRegion) => {
  const env = { CODEBUDDY_API_KEY: "account-key", ...(region !== undefined ? { CODEBUDDY_INTERNET_ENVIRONMENT: region } : {}) }
  const { view, save, test: testConnection, probe } = await render(undefined, { id: "work", template: "codebuddy", name: "Work CodeBuddy", env })
  await flushPromises()
  const expectedEnv = { ...env, CODEBUDDY_INTERNET_ENVIRONMENT: effectiveRegion }
  expect(view.get("[data-provider-codebuddy-china]").attributes("aria-checked")).toBe(String(checked))
  expect(view.get("[data-provider-advanced]").find("[data-provider-codebuddy-china]").exists()).toBe(false)
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ env: expectedEnv }))
  await view.get("[data-provider-test]").trigger("click")
  await flushPromises()
  expect(testConnection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ env: expectedEnv }))
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ env: expectedEnv }))
  expect(env).toEqual({ CODEBUDDY_API_KEY: "account-key", ...(region !== undefined ? { CODEBUDDY_INTERNET_ENVIRONMENT: region } : {}) })
})

test("CodeBuddy edition controls discovery, login, tests, and persistence without opening Advanced", async () => {
  vi.useFakeTimers()
  const { view, save, test: testConnection, terminals } = await render()
  const loginTerminal = { id: "codebuddy-login", title: "CodeBuddy sign in", cwd: "/home/user", cols: 100, rows: 24, status: "running" as const }
  const login = vi.fn().mockResolvedValue(loginTerminal)
  const probe = vi.fn().mockResolvedValue({ status: "found", binaryPath: "/tools/codebuddy", auth: "unknown", installable: true, loginAvailable: true })
  await view.setProps({ probe, login })
  await pick(view, "codebuddy")
  await flushPromises()
  expect(advancedOpen(view)).toBe(false)
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ env: { CODEBUDDY_INTERNET_ENVIRONMENT: "public" } }))
  await view.get("[data-provider-codebuddy-china]").trigger("click")
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  expect(view.get("[data-provider-codebuddy-china]").attributes("aria-checked")).toBe("true")
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ env: { CODEBUDDY_INTERNET_ENVIRONMENT: "internal" } }))
  expect(advancedOpen(view)).toBe(false)

  await view.get("[data-provider-login]").trigger("click")
  await flushPromises()
  expect(login).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ binaryPath: "/tools/codebuddy", env: { CODEBUDDY_INTERNET_ENVIRONMENT: "internal" } }))
  expect(view.find("[data-provider-codebuddy-china]").exists()).toBe(true)
  terminals.sessions.push({ ...loginTerminal, status: "exited", exitCode: 0 })
  await flushPromises()
  await view.get("[data-provider-test]").trigger("click")
  await flushPromises()
  expect(testConnection).toHaveBeenLastCalledWith(expect.objectContaining({ env: { CODEBUDDY_INTERNET_ENVIRONMENT: "internal" } }))

  await view.get("[data-provider-codebuddy-china]").trigger("click")
  expect(view.find("[data-provider-test-result]").exists()).toBe(false)
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ env: { CODEBUDDY_INTERNET_ENVIRONMENT: "public" } }))
  await view.get("[data-provider-test]").trigger("click")
  await flushPromises()
  expect(testConnection).toHaveBeenLastCalledWith(expect.objectContaining({ env: { CODEBUDDY_INTERNET_ENVIRONMENT: "public" } }))
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ env: { CODEBUDDY_INTERNET_ENVIRONMENT: "public" } }))
})

test("changing an existing CodeBuddy edition preserves other settings and replaces its region", async () => {
  const { view, save } = await render(undefined, { id: "work", template: "codebuddy", name: "Work", binaryPath: "/work/codebuddy", inheritShellEnvironment: false,
    env: { CODEBUDDY_API_KEY: "account-key", CODEBUDDY_INTERNET_ENVIRONMENT: "ioa" } })
  await view.get("[data-provider-codebuddy-china]").trigger("click")
  expect(view.get("[data-provider-codebuddy-china]").attributes("aria-checked")).toBe("true")
  await view.get("[data-provider-codebuddy-china]").trigger("click")
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith({ template: "codebuddy", name: "Work", binaryPath: "/work/codebuddy", icon: undefined, inheritShellEnvironment: false,
    env: { CODEBUDDY_API_KEY: "account-key", CODEBUDDY_INTERNET_ENVIRONMENT: "public" } })
})

test("CodeBuddy edition settings do not leak into another provider template", async () => {
  const { view, save, probe } = await render()
  await pick(view, "codebuddy")
  await view.get("[data-provider-codebuddy-china]").trigger("click")
  await view.get("[data-provider-back]").trigger("click")
  await pick(view, "cursor")
  await flushPromises()
  expect(view.find("[data-provider-codebuddy-china]").exists()).toBe(false)
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ template: "cursor", env: {} }))
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ template: "cursor", env: {} }))
})

test("tests the unsaved settings without saving and clears a result once launch settings change", async () => {
  let finish: (result: { agentName: string }) => void = () => {}
  const { view, save, test } = await render(undefined, undefined, vi.fn(() => new Promise(resolve => { finish = resolve })))
  await pick(view, "claude-code")
  await view.get('[name="provider-binary"]').setValue(" /opt/claude ")
  await button(view, "Test connection").trigger("click")
  expect(button(view, "Testing connection…").attributes("disabled")).toBeDefined()
  expect(view.get("[data-provider-test-result]").attributes("role")).toBe("status")
  finish({ agentName: "Claude Agent" })
  await flushPromises()
  expect(test).toHaveBeenCalledExactlyOnceWith({ template: "claude-code", name: "Claude Code", binaryPath: "/opt/claude", icon: undefined, inheritShellEnvironment: true, env: {} })
  expect(save).not.toHaveBeenCalled()
  expect(view.get("[data-provider-test-result]").text()).toBe("Connected to Claude Agent.")
  await view.get('[name="provider-name"]').setValue("Renamed")
  expect(view.find("[data-provider-test-result]").exists()).toBe(true)
  await view.get('[name="provider-binary"]').setValue("/opt/other")
  expect(view.find("[data-provider-test-result]").exists()).toBe(false)
  expect(view.emitted("saved")).toBeUndefined()
})

test("shows the daemon's failure and ignores a result from settings edited during the test", async () => {
  let finish: (error: Error) => void = () => {}
  const test = vi.fn()
    .mockRejectedValueOnce(new Error("Claude Code native binary not found at /missing"))
    .mockImplementationOnce(() => new Promise((_, reject) => { finish = reject }))
  const { view } = await render(undefined, undefined, test)
  await pick(view, "codex")
  await button(view, "Test connection").trigger("click")
  await flushPromises()
  const failure = view.get("[data-provider-test-result]")
  expect(failure.attributes("role")).toBe("alert")
  expect(failure.text()).toBe("Connection failed: Claude Code native binary not found at /missing")
  expect(view.find("[data-provider-test-details-toggle]").exists()).toBe(false)
  await button(view, "Test connection").trigger("click")
  await view.get('[name="provider-binary"]').setValue("/opt/codex")
  finish(new Error("stale failure"))
  await flushPromises()
  expect(view.find("[data-provider-test-result]").exists()).toBe(false)
  expect(button(view, "Test connection").attributes("disabled")).toBeUndefined()
})

test("summarizes a multi-line failure and reveals the full output on request", async () => {
  const output = "ACP initialize failed: Authentication required\n    at initialize (acp.js:212:11)\nstderr: not logged in"
  const { view } = await render(undefined, undefined, vi.fn().mockRejectedValue(new Error(output)))
  await pick(view, "codex")
  await button(view, "Test connection").trigger("click")
  await flushPromises()
  expect(view.get("[data-provider-test-summary]").text()).toBe("Connection failed: ACP initialize failed: Authentication required")
  expect(view.find("[data-provider-test-details]").exists()).toBe(false)
  await view.get("[data-provider-test-details-toggle]").trigger("click")
  expect(view.get("[data-provider-test-details]").text()).toBe(output)
  expect(view.get("[data-provider-test-details-toggle]").attributes("aria-expanded")).toBe("true")
})

test("an edit made in the same tick as Test is part of the tested settings", async () => {
  const { view, test } = await render()
  await pick(view, "codex")
  const binary = view.get('[name="provider-binary"]').element as HTMLInputElement
  binary.value = "/opt/codex"
  binary.dispatchEvent(new Event("input"))
  ;(button(view, "Test connection").element as HTMLButtonElement).click()
  await flushPromises()
  expect(test).toHaveBeenCalledWith(expect.objectContaining({ binaryPath: "/opt/codex" }))
  expect(view.get("[data-provider-test-result]").text()).toBe("Connected to Claude Agent.")
})

test("validates the form before testing", async () => {
  const { view, test } = await render()
  await pick(view, "codex")
  await view.get('[name="provider-name"]').setValue(" ")
  await button(view, "Test connection").trigger("click")
  expect(view.get('[role="alert"]').text()).toBe("Enter a provider name.")
  expect(test).not.toHaveBeenCalled()
})

test("keeps the template immutable when editing and supports removing variables", async () => {
  const { view, save } = await render(undefined, { id: "codex", template: "codex", name: "Personal", icon: "claude", binaryPath: "/old/codex", env: { TOKEN: "secret" } })
  expect(view.find("[data-provider-template-choice]").exists()).toBe(false)
  expect(view.find("[data-provider-back]").exists()).toBe(false)
  expect(view.get("[data-provider-template]").text()).toBe("Codex on my-machine")
  // Existing overrides are visible without expanding Advanced.
  expect(advancedOpen(view)).toBe(true)
  await view.get('[name="provider-binary"]').setValue("  ")
  await view.get('[aria-label="Remove environment variable 1"]').trigger("click")
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith({ template: "codex", name: "Personal", binaryPath: undefined, icon: "claude", inheritShellEnvironment: true, env: {} })
})

test("rejects missing and duplicate environment names before saving and reveals them", async () => {
  const { view, save } = await render()
  await pick(view, "codex")
  await button(view, "Add variable").trigger("click")
  expect(advancedOpen(view)).toBe(false)
  await view.get("form").trigger("submit")
  expect(view.get('[role="alert"]').text()).toContain("Each variable needs a name")
  expect(advancedOpen(view)).toBe(true)
  expect(save).not.toHaveBeenCalled()
  await view.get('[aria-label="Environment variable 1 key"]').setValue("API_KEY")
  await button(view, "Add variable").trigger("click")
  await view.get('[aria-label="Environment variable 2 key"]').setValue(" API_KEY ")
  await view.get("form").trigger("submit")
  expect(view.get('[role="alert"]').text()).toBe("Environment variable names must be unique.")
  expect(save).not.toHaveBeenCalled()
  await view.get('[aria-label="Environment variable 2 key"]').setValue("SECOND_KEY")
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith({ template: "codex", name: "Codex", binaryPath: undefined, icon: undefined, inheritShellEnvironment: true, env: { API_KEY: "", SECOND_KEY: "" } })
})

test("prevents duplicate saves and dismissal while saving, and retains an unsuccessful draft", async () => {
  let reject!: (error: Error) => void
  const save = vi.fn().mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail })).mockResolvedValue(undefined)
  const { view } = await render(save)
  await pick(view, "codex")
  await view.get('[name="provider-name"]').setValue("Work")
  await view.get("form").trigger("submit")
  expect(view.get('button[type="submit"]').attributes("disabled")).toBeDefined()
  expect(button(view, "Cancel").attributes("disabled")).toBeDefined()
  expect(view.get("[data-provider-back]").attributes("aria-disabled")).toBe("true")
  await view.get("form").trigger("submit")
  await view.get("[role=dialog]").trigger("keydown", { key: "Escape" })
  expect(save).toHaveBeenCalledTimes(1)
  expect(view.emitted("cancel")).toBeUndefined()
  reject(new Error("Disk is full"))
  await flushPromises()
  expect(view.get('[role="alert"]').text()).toBe("Disk is full")
  expect((view.get('[name="provider-name"]').element as HTMLInputElement).value).toBe("Work")
  await view.get("form").trigger("submit")
  await flushPromises()
  await vi.waitFor(() => expect(view.emitted("saved")).toEqual([[]]))
})

test("localizes the form and cancels without changing settings", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const { view, save } = await render()
  expect(view.text()).toContain("Anthropic 的编程 Agent")
  await pick(view, "codex")
  expect(view.text()).toContain("环境变量")
  await view.get("[role=dialog]").trigger("keydown", { key: "Escape" })
  await vi.waitFor(() => expect(view.emitted("cancel")).toEqual([[]]))
  expect(save).not.toHaveBeenCalled()
})

test("offers login separately, blocks Test during login, and saves the discovered executable", async () => {
  const { view, save, test: testConnection, terminals } = await render()
  const login = vi.fn().mockResolvedValue({ id: "login-1", title: "Login", cwd: "/home/user", cols: 80, rows: 24, status: "running" })
  await view.setProps({ login, probe: vi.fn().mockResolvedValue({ status: "found", binaryPath: "/tools/cursor-agent", auth: "unauthenticated", installable: true, loginAvailable: true }) })
  await pick(view, "cursor")
  await flushPromises()
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe("/tools/cursor-agent")
  await view.get("[data-provider-login]").trigger("click")
  await flushPromises()
  expect(login).toHaveBeenCalledExactlyOnceWith({ template: "cursor", name: "Cursor", binaryPath: "/tools/cursor-agent", inheritShellEnvironment: true, env: {} })
  expect(testConnection).not.toHaveBeenCalled()
  // Setup stays compact while it runs and keeps the form disabled until it finishes.
  expect(view.get("[role=dialog]").attributes("data-provider-expanded")).toBeUndefined()
  expect(view.find('[name="provider-name"]').exists()).toBe(true)
  expect(view.find("[data-provider-advanced]").exists()).toBe(true)
  expect(view.get("[data-provider-test]").attributes("disabled")).toBeDefined()
  expect(view.get('button[type="submit"]').attributes("disabled")).toBeDefined()
  terminals.sessions.push({ id: "login-1", title: "Login", cwd: "/home/user", cols: 80, rows: 24, status: "exited", exitCode: 0 })
  await flushPromises()
  expect(view.get("[role=dialog]").attributes("data-provider-expanded")).toBeUndefined()
  expect(view.find('[name="provider-name"]').exists()).toBe(true)
  expect(view.find("[data-provider-terminal]").exists()).toBe(true)
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith({ template: "cursor", name: "Cursor", binaryPath: undefined, icon: undefined, inheritShellEnvironment: true, env: {} })
  expect(testConnection).not.toHaveBeenCalled()
})

test("bundled DeepSeek signs in, refreshes authentication, and keeps its runtime path implicit", async () => {
  const { view, save, test: testConnection, terminals } = await render()
  const loginTerminal = { id: "deepseek-login", title: "DeepSeek Harness sign in", cwd: "/home/user", cols: 100, rows: 24, status: "running" as const }
  const login = vi.fn().mockResolvedValue(loginTerminal)
  const probe = vi.fn()
    .mockResolvedValueOnce({ status: "found", version: "0.2.2-rc.1", auth: "unauthenticated", installable: false, loginAvailable: true })
    .mockResolvedValue({ status: "found", version: "0.2.2-rc.1", auth: "authenticated", installable: false, loginAvailable: true })
  await view.setProps({ login, probe })
  await pick(view, "deepseek-harness")
  await flushPromises()
  expect(view.get("[data-provider-status]").text()).toContain("Not signed in")
  expect(view.find("[data-provider-install]").exists()).toBe(false)

  await view.get("[data-provider-login]").trigger("click")
  await flushPromises()
  const input = { template: "deepseek-harness", name: "DeepSeek Harness", binaryPath: undefined, inheritShellEnvironment: true, env: {} }
  expect(login).toHaveBeenCalledExactlyOnceWith(input)
  expect(view.get("[role=dialog]").attributes("data-provider-expanded")).toBeUndefined()
  expect(view.get("[data-provider-test]").attributes("disabled")).toBeDefined()
  expect(save).not.toHaveBeenCalled()

  terminals.sessions.push({ ...loginTerminal, status: "exited", exitCode: 0 })
  await flushPromises()
  expect(probe).toHaveBeenCalledTimes(2)
  expect(probe).toHaveBeenLastCalledWith(input)
  expect(view.get("[data-provider-status]").text()).toBe("Ready0.2.2-rc.1")
  expect(view.find("[data-provider-terminal]").exists()).toBe(true)
  expect(view.get("[role=dialog]").attributes("data-provider-expanded")).toBeUndefined()
  expect((view.get('[name="provider-binary"]').element as HTMLInputElement).value).toBe("")

  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...input, icon: undefined })
  expect(testConnection).not.toHaveBeenCalled()
})

test("a completed installation keeps the discovered path as a placeholder and retains login state", async () => {
  const { view, terminals } = await render()
  const probe = vi.fn().mockResolvedValueOnce({ status: "missing", auth: "unknown", installable: true, loginAvailable: false })
    .mockResolvedValue({ status: "found", binaryPath: "/installed/codex", auth: "unauthenticated", installable: true, loginAvailable: true })
  const install = vi.fn().mockResolvedValue({ id: "install-1", title: "Install", cwd: "/home/user", cols: 80, rows: 24, status: "running" })
  await view.setProps({ probe, install })
  await pick(view, "codex")
  await flushPromises()
  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  terminals.sessions.push({ id: "install-1", title: "Install", cwd: "/home/user", cols: 80, rows: 24, status: "exited", exitCode: 0 })
  await flushPromises()
  expect((view.get('[name="provider-binary"]').element as HTMLInputElement).value).toBe("")
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe("/installed/codex")
  expect(view.get("[data-provider-status]").text()).toContain("Not signed in")
  expect(view.get("[data-provider-login]").attributes("disabled")).toBeUndefined()
  expect(probe).toHaveBeenCalledTimes(2)
})

test("a completed installation clears a broken custom path so Save does not re-pin it", async () => {
  vi.useFakeTimers()
  const missing = { status: "missing" as const, auth: "unknown" as const, installable: true, loginAvailable: false }
  const found = { status: "found" as const, binaryPath: "/installed/codex", auth: "unauthenticated" as const, installable: true, loginAvailable: true }
  const { view, save, terminals } = await render()
  const probe = vi.fn().mockImplementation(async (provider: { binaryPath?: string }) =>
    provider.binaryPath ? missing : found)
  const install = vi.fn().mockResolvedValue({ id: "install-1", title: "Install", cwd: "/home/user", cols: 80, rows: 24, status: "running" })
  await view.setProps({ probe, install })
  await pick(view, "codex")
  await flushPromises()
  await view.get("[data-provider-advanced] > button").trigger("click")
  await view.get('[name="provider-binary"]').setValue("/missing/codex")
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  expect((view.get('[name="provider-binary"]').element as HTMLInputElement).value).toBe("/missing/codex")
  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  terminals.sessions.push({ id: "install-1", title: "Install", cwd: "/home/user", cols: 80, rows: 24, status: "exited", exitCode: 0 })
  await flushPromises()
  expect((view.get('[name="provider-binary"]').element as HTMLInputElement).value).toBe("")
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe("/installed/codex")
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ template: "codex", binaryPath: undefined }))
})

test("reinstall keeps a working custom path instead of clearing it", async () => {
  vi.useFakeTimers()
  const custom = { status: "found" as const, binaryPath: "/custom/codex", auth: "authenticated" as const, installable: true, loginAvailable: true }
  const rediscovered = { status: "found" as const, binaryPath: "/installed/codex", auth: "authenticated" as const, installable: true, loginAvailable: true }
  const { view, save, terminals } = await render()
  const probe = vi.fn().mockImplementation(async (provider: { binaryPath?: string }) =>
    provider.binaryPath === "/custom/codex" ? custom : rediscovered)
  const install = vi.fn().mockResolvedValue({ id: "install-1", title: "Install", cwd: "/home/user", cols: 80, rows: 24, status: "running" })
  await view.setProps({ probe, install })
  await pick(view, "codex")
  await flushPromises()
  await view.get("[data-provider-advanced] > button").trigger("click")
  await view.get('[name="provider-binary"]').setValue("/custom/codex")
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  expect((view.get('[name="provider-binary"]').element as HTMLInputElement).value).toBe("/custom/codex")
  expect(view.get("[data-provider-install]").text()).toMatch(/Reinstall/i)
  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  terminals.sessions.push({ id: "install-1", title: "Install", cwd: "/home/user", cols: 80, rows: 24, status: "exited", exitCode: 0 })
  await flushPromises()
  expect((view.get('[name="provider-binary"]').element as HTMLInputElement).value).toBe("/custom/codex")
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ template: "codex", binaryPath: "/custom/codex" }))
})

test("a pin recheck exception after install keeps the pin and still adopts rediscovery", async () => {
  vi.useFakeTimers()
  const custom = { status: "found" as const, binaryPath: "/custom/codex", auth: "authenticated" as const, installable: true, loginAvailable: true }
  const rediscovered = { status: "found" as const, binaryPath: "/installed/codex", auth: "authenticated" as const, installable: true, loginAvailable: true }
  const { view, save, terminals } = await render()
  let failPinRecheck = false
  const probe = vi.fn().mockImplementation(async (provider: { binaryPath?: string }) => {
    if (provider.binaryPath === "/custom/codex") {
      if (failPinRecheck) throw new Error("pin probe failed")
      return custom
    }
    return rediscovered
  })
  const install = vi.fn().mockResolvedValue({ id: "install-1", title: "Install", cwd: "/home/user", cols: 80, rows: 24, status: "running" })
  await view.setProps({ probe, install })
  await pick(view, "codex")
  await flushPromises()
  await view.get("[data-provider-advanced] > button").trigger("click")
  await view.get('[name="provider-binary"]').setValue("/custom/codex")
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  failPinRecheck = true
  terminals.sessions.push({ id: "install-1", title: "Install", cwd: "/home/user", cols: 80, rows: 24, status: "exited", exitCode: 0 })
  await flushPromises()
  expect(view.find("[data-provider-status]").text()).not.toContain("pin probe failed")
  expect((view.get('[name="provider-binary"]').element as HTMLInputElement).value).toBe("/custom/codex")
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe("/installed/codex")
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ template: "codex", binaryPath: "/custom/codex" }))
})

test("reinstall clears a custom path the installer removed", async () => {
  vi.useFakeTimers()
  const custom = { status: "found" as const, binaryPath: "/custom/codex", auth: "authenticated" as const, installable: true, loginAvailable: true }
  const missing = { status: "missing" as const, auth: "unknown" as const, installable: true, loginAvailable: false }
  const rediscovered = { status: "found" as const, binaryPath: "/installed/codex", auth: "authenticated" as const, installable: true, loginAvailable: true }
  const { view, save, terminals } = await render()
  let customGone = false
  const probe = vi.fn().mockImplementation(async (provider: { binaryPath?: string }) => {
    if (provider.binaryPath === "/custom/codex") return customGone ? missing : custom
    return rediscovered
  })
  const install = vi.fn().mockResolvedValue({ id: "install-1", title: "Install", cwd: "/home/user", cols: 80, rows: 24, status: "running" })
  await view.setProps({ probe, install })
  await pick(view, "codex")
  await flushPromises()
  await view.get("[data-provider-advanced] > button").trigger("click")
  await view.get('[name="provider-binary"]').setValue("/custom/codex")
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  customGone = true
  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  terminals.sessions.push({ id: "install-1", title: "Install", cwd: "/home/user", cols: 80, rows: 24, status: "exited", exitCode: 0 })
  await flushPromises()
  expect((view.get('[name="provider-binary"]').element as HTMLInputElement).value).toBe("")
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe("/installed/codex")
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ template: "codex", binaryPath: undefined }))
})

test("testing the connection keeps a discovered executable", async () => {
  let finish!: (result: { agentName: string }) => void
  const { view, save, test: testConnection } = await render(undefined, undefined, vi.fn(() => new Promise(resolve => { finish = resolve })))
  const found = { status: "found" as const, binaryPath: "/tools/cursor-agent", version: "1.0", auth: "unauthenticated" as const, installable: true, loginAvailable: true }
  const probe = vi.fn().mockResolvedValue(found)
  await view.setProps({ probe })
  await pick(view, "cursor")
  await flushPromises()
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe(found.binaryPath)
  const probeCalls = probe.mock.calls.length
  await button(view, "Test connection").trigger("click")
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe(found.binaryPath)
  expect(view.get("[data-provider-status]").text()).toContain("Not signed in")
  expect(probe).toHaveBeenCalledTimes(probeCalls)
  finish({ agentName: "Cursor" })
  await flushPromises()
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe(found.binaryPath)
  expect(probe).toHaveBeenCalledTimes(probeCalls)
  await view.get("form").trigger("submit")
  expect(testConnection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ binaryPath: undefined }))
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ template: "cursor", binaryPath: undefined, env: {} }))
})

test("environment edits keep a discovered executable and rediscover after an invalid row", async () => {
  vi.useFakeTimers()
  const found = { status: "found" as const, binaryPath: "/tools/cursor-agent", version: "1.0", auth: "authenticated" as const, installable: true, loginAvailable: true }
  let finish!: (result: typeof found) => void
  const probe = vi.fn().mockResolvedValueOnce(found).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const { view, save } = await render()
  await view.setProps({ probe })
  await pick(view, "cursor")
  await flushPromises()
  await button(view, "Add variable").trigger("click")
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe(found.binaryPath)
  expect(view.get("[data-provider-status]").text()).toContain("Ready")
  await view.get("form").trigger("submit")
  expect(save).not.toHaveBeenCalled()
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).toBe(found.binaryPath)
  await view.get('[aria-label="Environment variable 1 key"]').setValue("API_KEY")
  await vi.advanceTimersByTimeAsync(300)
  expect(probe).toHaveBeenCalledTimes(2)
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith({ template: "cursor", name: "Cursor", binaryPath: undefined, icon: undefined, inheritShellEnvironment: true, env: { API_KEY: "" } })
  finish(found)
  await flushPromises()
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ template: "cursor", env: { API_KEY: "" } }))
})

test("choosing a different template drops the previous executable and environment", async () => {
  const found = { status: "found" as const, binaryPath: "/tools/codex", version: "1.0", auth: "unauthenticated" as const, installable: true, loginAvailable: true }
  const { view, save } = await render()
  const probe = vi.fn().mockImplementation(async (provider: { template: string }) => provider.template === "cursor" ? new Promise(() => {}) : found)
  await view.setProps({ probe })
  await pick(view, "codex")
  await flushPromises()
  await view.get('[name="provider-binary"]').setValue("/custom/codex")
  await button(view, "Add variable").trigger("click")
  await view.get('[aria-label="Environment variable 1 key"]').setValue("TOKEN")
  await view.get('[aria-label="Environment variable 1 value"]').setValue("secret")
  await view.get("[data-provider-back]").trigger("click")
  await pick(view, "cursor")
  expect((view.get('[name="provider-binary"]').element as HTMLInputElement).value).toBe("")
  expect(view.find("[data-environment-row]").exists()).toBe(false)
  expect(view.get('[name="provider-binary"]').attributes("placeholder")).not.toBe("/tools/codex")
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith({ template: "cursor", name: "Cursor", binaryPath: undefined, icon: undefined, inheritShellEnvironment: true, env: {} })
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ template: "cursor", binaryPath: undefined, env: {} }))
})

test("Set path opens Advanced when the CLI cannot be installed automatically", async () => {
  const { view } = await render()
  await view.setProps({ probe: vi.fn().mockResolvedValue({ status: "missing", auth: "unknown", installable: false, loginAvailable: false, installMessage: "No installer for this platform." }) })
  await pick(view, "codex")
  await flushPromises()
  expect(advancedOpen(view)).toBe(false)
  await view.get("[data-provider-set-path]").trigger("click")
  await flushPromises()
  expect(advancedOpen(view)).toBe(true)
})

test("saves shell environment preference and invalidates a previous test", async () => {
  const { view, save, test } = await render(undefined, { id: "codex", template: "codex", name: "Codex", env: {}, inheritShellEnvironment: true })
  expect(advancedOpen(view)).toBe(false)
  await view.get("[data-provider-advanced] > button").trigger("click")
  const toggle = view.get("[data-provider-shell-environment]")
  expect(toggle.attributes("aria-checked")).toBe("true")
  await button(view, "Test connection").trigger("click")
  await flushPromises()
  expect(view.get("[data-provider-test-result]").text()).toBe("Connected to Claude Agent.")
  expect(test).toHaveBeenCalledWith(expect.objectContaining({ inheritShellEnvironment: true }))
  await toggle.trigger("click")
  expect(view.find("[data-provider-test-result]").exists()).toBe(false)
  await toggle.trigger("click")
  await button(view, "Test connection").trigger("click")
  await flushPromises()
  expect(view.get("[data-provider-test-result]").text()).toBe("Connected to Claude Agent.")
  await toggle.trigger("click")
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledExactlyOnceWith({ template: "codex", name: "Codex", binaryPath: undefined, icon: undefined, inheritShellEnvironment: false, env: {} })
})

test("uses the target machine default and preserves an explicit disabled setting", async () => {
  const { view, save } = await render(undefined, undefined, undefined, false)
  await pick(view, "codex")
  await view.get("[data-provider-advanced] > button").trigger("click")
  expect(view.get("[data-provider-shell-environment]").attributes("aria-checked")).toBe("false")
  await view.get("form").trigger("submit")
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ inheritShellEnvironment: false }))
})
