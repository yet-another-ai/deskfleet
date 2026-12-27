import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia } from "pinia"
import { defineComponent, h, reactive, type Component } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import type { AgentProviderInput, ProviderProbeResult } from "@deskfleet/protocol/provider"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import { i18n } from "../../i18n/index.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import ProviderSetup from "./ProviderSetup.vue"

const provider: AgentProviderInput = { template: "codex", name: "Codex", env: {} }
const missing: ProviderProbeResult = { status: "missing", auth: "unknown", installable: true, loginAvailable: false }
const found: ProviderProbeResult = { status: "found", binaryPath: "/home/user/.local/bin/codex", version: "codex-cli 1.0", auth: "unauthenticated", installable: true, loginAvailable: true }
const terminal: TerminalSummary = { id: "setup-1", title: "Codex setup", cwd: "/home/user", cols: 80, rows: 24, status: "running" }
let wrapper: VueWrapper | undefined

function render(
  probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue(missing),
  input = provider,
  stubs: Record<string, Component | boolean> = { LiveTerminal: true },
  autoLogin = false,
) {
  const pinia = createPinia()
  const terminals = useTerminalsStore(pinia)
  const install = vi.fn().mockResolvedValue(terminal)
  const login = vi.fn().mockResolvedValue(terminal)
  wrapper = mount(ProviderSetup, {
    props: { provider: input, machineName: "build-machine", probe, install, login, ...(autoLogin ? { autoLogin: true } : {}) },
    global: { plugins: [pinia, i18n], stubs },
  })
  return { view: wrapper, probe, install, login, terminals }
}

afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.useRealTimers(); i18n.global.locale.value = "en-US" })

test("probes as soon as the form opens and when its selected template changes", async () => {
  const { view, probe } = render()
  expect(probe).toHaveBeenCalledExactlyOnceWith(provider)
  await flushPromises()
  expect(view.get("[data-provider-status]").text()).toBe("Not installedInstall the official CLI on build-machine.")
  expect(view.get("[data-provider-install]").text()).toBe("Install")
  expect(view.find("[data-provider-login]").exists()).toBe(false)
  await view.setProps({ provider: { ...provider, template: "claude-code", name: "Claude Code" } })
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ template: "claude-code" }))
})

test("debounces changed launch settings and discards a previous template's late result", async () => {
  vi.useFakeTimers()
  let finish!: (value: ProviderProbeResult) => void
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>()
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValue(missing)
  const { view } = render(probe)
  await view.setProps({ provider: { ...provider, template: "grok", name: "Grok" } })
  await flushPromises()
  finish(found)
  await flushPromises()
  expect(view.find("[data-provider-binary-found]").exists()).toBe(false)
  await view.setProps({ provider: { ...provider, template: "grok", name: "Grok", binaryPath: "/tools/grok" } })
  await view.setProps({ provider: { ...provider, template: "grok", name: "Grok", binaryPath: "/tools/grok", env: { PATH: "/tools" } } })
  expect(probe).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(300)
  expect(probe).toHaveBeenCalledTimes(3)
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ binaryPath: "/tools/grok", env: { PATH: "/tools" } }))
})

test("installs and reinstalls in separate terminals, refreshing the installed path and version each time", async () => {
  const updated: ProviderProbeResult = { ...found, binaryPath: "/tools/codex", version: "codex-cli 2.0", auth: "authenticated" }
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>()
    .mockImplementation(async provider => provider.binaryPath ? missing : (probe.mock.calls.filter(([value]) => !value.binaryPath).length > 1 ? updated : found))
  const input = { ...provider, binaryPath: "/missing/codex" }
  const { view, install, login, terminals } = render(probe, input)
  const reinstallTerminal = { ...terminal, id: "setup-2" }
  install.mockResolvedValueOnce(terminal).mockResolvedValueOnce(reinstallTerminal)
  await flushPromises()
  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  expect(install).toHaveBeenCalledExactlyOnceWith(input)
  expect(login).not.toHaveBeenCalled()
  expect(view.find("[data-provider-terminal]").exists()).toBe(true)
  expect((view.get("[data-provider-terminal]").element as HTMLElement).style.display).toBe("none")
  // The running operation's Stop is the only action until it finishes.
  expect(view.find("[data-provider-probe]").exists()).toBe(false)
  expect(view.find("[data-provider-install]").exists()).toBe(false)
  expect(view.emitted("busy")?.at(-1)).toEqual([true])
  terminals.sessions.push({ ...terminal, status: "exited", exitCode: 0 })
  await flushPromises()
  expect(probe).toHaveBeenCalledWith({ ...input, binaryPath: undefined })
  expect(probe).toHaveBeenLastCalledWith(input)
  expect(view.emitted("binaryPath")).toEqual([[""]])
  expect(view.emitted("resolved")?.at(-1)).toEqual([found.binaryPath])
  expect(view.emitted("busy")?.at(-1)).toEqual([false])
  expect(view.get("[data-provider-status]").text()).toContain("Not signed in")
  expect((view.get("[data-provider-terminal]").element as HTMLElement).style.display).not.toBe("none")
  expect(view.get("[data-provider-install]").text()).toBe("Reinstall")

  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  expect(install).toHaveBeenCalledTimes(2)
  expect(install).toHaveBeenLastCalledWith(input)
  expect(view.find("[data-provider-terminal]").exists()).toBe(true)
  expect((view.get("[data-provider-terminal]").element as HTMLElement).style.display).toBe("none")
  expect(view.find("[data-provider-install]").exists()).toBe(false)
  expect(view.find("[data-provider-login]").exists()).toBe(false)
  terminals.sessions.push({ ...reinstallTerminal, status: "exited", exitCode: 0 })
  await flushPromises()
  // Harness keeps the missing pin on the provider prop, so each finish re-checks and clears it.
  expect(probe).toHaveBeenLastCalledWith(input)
  expect(view.emitted("binaryPath")).toEqual([[""], [""]])
  expect(view.emitted("resolved")?.at(-1)).toEqual([updated.binaryPath])
  expect(view.get("[data-provider-status]").text()).toBe("Readycodex-cli 2.0")
  expect(view.get("[data-provider-install]").text()).toBe("Reinstall")
  expect((view.get("[data-provider-terminal]").element as HTMLElement).style.display).not.toBe("none")
  expect(view.emitted("busy")?.at(-1)).toEqual([false])
})

test("login runs independently and refreshes auth without assuming a successful exit means signed in", async () => {
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValueOnce(found).mockResolvedValue({ ...found, auth: "unknown" })
  const { view, install, login, terminals } = render(probe)
  await flushPromises()
  expect(view.get("[data-provider-install]").text()).toBe("Reinstall")
  await view.get("[data-provider-login]").trigger("click")
  await flushPromises()
  expect(login).toHaveBeenCalledExactlyOnceWith({ ...provider, binaryPath: found.binaryPath })
  expect(install).not.toHaveBeenCalled()
  expect(view.find("[data-provider-install]").exists()).toBe(false)
  expect(view.find("[data-provider-login-hint]").exists()).toBe(false)
  terminals.sessions.push({ ...terminal, status: "exited", exitCode: 0 })
  await flushPromises()
  expect(probe).toHaveBeenCalledTimes(2)
  // An unknown status is not reported as signed in or signed out.
  expect(view.get("[data-provider-status]").text()).toBe("Installedcodex-cli 1.0")
  expect(view.get("[data-provider-install]").text()).toBe("Reinstall")
})

test("labels the login action as re-login when the provider is already authenticated", async () => {
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue({ ...found, auth: "authenticated" })
  const { view } = render(probe)
  await flushPromises()
  expect(view.get("[data-provider-login]").text()).toBe("Re-login")
})

test("starts login automatically when requested by a login dialog", async () => {
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue(found)
  const { view, login } = render(probe, provider, { LiveTerminal: true }, true)
  await flushPromises()
  expect(login).toHaveBeenCalledExactlyOnceWith({ ...provider, binaryPath: found.binaryPath })
  expect(view.find("[data-provider-stop]").exists()).toBe(true)
})

test("detaches reactive provider props before setup RPC calls", async () => {
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue(found)
  const input = reactive<AgentProviderInput>({ template: "codex", name: "Codex", env: { PROFILE: "work" } })
  const { view, login } = render(probe, input)
  await flushPromises()
  expect(() => structuredClone(probe.mock.calls[0]![0])).not.toThrow()
  await view.get("[data-provider-login]").trigger("click")
  await flushPromises()
  expect(() => structuredClone(login.mock.calls[0]![0])).not.toThrow()
})

test.each([...([
  ["en-US", "Enter /login to sign in, then /quit to return."],
  ["zh-cmn-Hans-CN", "输入 /login 登录，完成后输入 /quit 返回。"],
  ["ja-JP", "/login を入力してログインし、/quit で戻ってください。"],
] as const).flatMap(([locale, hint]) => ([
  { template: "pi", name: "Pi Coding Agent", locale, hint },
  { template: "omp", name: "Oh My Pi", locale, hint },
] as const)),
  { template: "codebuddy", name: "CodeBuddy Code", locale: "en-US", hint: "Follow CodeBuddy's startup prompts or enter /login to sign in, then /exit to return." },
  { template: "codebuddy", name: "CodeBuddy Code", locale: "zh-cmn-Hans-CN", hint: "按照 CodeBuddy 的启动提示或输入 /login 登录，完成后输入 /exit 返回。" },
  { template: "codebuddy", name: "CodeBuddy Code", locale: "ja-JP", hint: "CodeBuddy の起動時の案内に従うか、/login を入力してログインし、/exit で戻ってください。" },
] as const)("guides $name login in $locale until its terminal exits", async ({ template, name, locale, hint }) => {
  i18n.global.locale.value = locale
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue({ ...found, binaryPath: `/tools/${template}`, version: "0.65.0" })
  const { view, terminals } = render(probe, { template, name, env: {} })
  await flushPromises()
  expect(view.find("[data-provider-login-hint]").exists()).toBe(false)
  await view.get("[data-provider-login]").trigger("click")
  await flushPromises()
  expect(view.get("[data-provider-login-hint]").text()).toBe(hint)
  terminals.sessions.push({ ...terminal, status: "exited", exitCode: 0 })
  await flushPromises()
  expect(view.find("[data-provider-login-hint]").exists()).toBe(false)
})

test("shows and hides the running setup output on demand", async () => {
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue(found)
  const { view, terminals } = render(probe)
  await flushPromises()
  await view.get("[data-provider-login]").trigger("click")
  await flushPromises()
  const output = () => view.get("[data-provider-terminal]").element as HTMLElement
  expect(output().style.display).toBe("none")
  expect(view.get("[data-provider-output-toggle]").text()).toBe("Show output")
  await view.get("[data-provider-output-toggle]").trigger("click")
  expect(output().style.display).not.toBe("none")
  expect(view.get("[data-provider-output-toggle]").text()).toBe("Hide output")
  await view.get("[data-provider-output-toggle]").trigger("click")
  expect(output().style.display).toBe("none")
  expect(view.get("[data-provider-output-toggle]").text()).toBe("Show output")
  terminals.sessions.push({ ...terminal, status: "exited", exitCode: 0 })
  await flushPromises()
  expect(output().style.display).not.toBe("none")
})

test("a failed installer removes the setup terminal and reports a friendly failure without adopting a path", async () => {
  const { view, probe, terminals } = render()
  await flushPromises()
  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  terminals.sessions.push({ ...terminal, status: "exited", exitCode: 7 })
  await flushPromises()
  expect(view.get("[data-provider-setup-error]").text()).toContain("Installation didn't complete")
  expect(view.get("[data-provider-error-output]").text()).toContain("Exit code: 7")
  expect(view.find("[data-provider-operation]").exists()).toBe(false)
  expect(view.emitted("binaryPath")).toBeUndefined()
  expect(probe).toHaveBeenCalledOnce()
  expect(view.emitted("busy")?.at(-1)).toEqual([false])
})

test("a failed sign-in quotes the provider error once and removes the terminal when it exits", async () => {
  const output = "Opening browser for Google sign-in…\nError: invalid_grant: Token has been expired or revoked."
  const LiveTerminalStub = defineComponent({
    setup(_props, { expose }) {
      expose({ snapshot: () => output })
      return () => h("div")
    },
  })
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue(found)
  const { view, terminals } = render(probe, provider, { LiveTerminal: LiveTerminalStub })
  await flushPromises()
  await view.get("[data-provider-login]").trigger("click")
  await flushPromises()
  terminals.sessions.push({ ...terminal, status: "exited", exitCode: 1 })
  await flushPromises()
  const alert = view.get("[data-provider-setup-error]").text()
  expect(alert).toContain("Sign-in didn't complete")
  expect(alert).toContain("Error: invalid_grant: Token has been expired or revoked.")
  expect(alert).toContain("Setup details")
  expect(alert).toContain("Exit code: 1")
  expect(view.get("[data-provider-error-detail]").text()).toBe("Error: invalid_grant: Token has been expired or revoked.")
  expect(view.get("[data-provider-error-output] pre").text()).toBe("Opening browser for Google sign-in…")
  expect(view.get("[data-provider-error-output]").text()).not.toContain("Error: invalid_grant")
  expect(view.find("[data-provider-operation]").exists()).toBe(false)
  expect(view.find("[data-provider-terminal]").exists()).toBe(false)
})

test("Stop explicitly hangs up the setup terminal and allows the form to continue", async () => {
  const { view, probe, terminals } = render()
  const hangup = vi.spyOn(terminals, "hangup").mockResolvedValue()
  await flushPromises()
  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  await view.get("[data-provider-stop]").trigger("click")
  await flushPromises()
  expect(hangup).toHaveBeenCalledExactlyOnceWith(terminal.id)
  expect(view.find("[data-provider-terminal]").exists()).toBe(false)
  expect(probe).toHaveBeenCalledTimes(2)
  expect(view.find("[data-provider-install]").exists()).toBe(true)
  expect(view.emitted("busy")?.at(-1)).toEqual([false])
})

test("generic ACP and unsupported platforms do not offer install or login, and point to a custom path", async () => {
  const { view } = render(undefined, { ...provider, template: "acp" })
  await flushPromises()
  expect(view.find("[data-provider-install]").exists()).toBe(false)
  expect(view.find("[data-provider-login]").exists()).toBe(false)
  await view.get("[data-provider-set-path]").trigger("click")
  expect(view.emitted("editPath")).toEqual([[]])
  await view.setProps({ probe: async () => ({ ...missing, installable: false, installMessage: "This platform has no installer." }) })
  await view.setProps({ provider })
  await flushPromises()
  expect(view.get("[data-provider-status-detail]").text()).toBe("This platform has no installer.")
  expect(view.find("[data-provider-install]").exists()).toBe(false)
  expect(view.find("[data-provider-set-path]").exists()).toBe(true)
})

test("installed custom ACP and providers without an installer do not offer reinstallation", async () => {
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue(found)
  const { view } = render(probe, { ...provider, template: "acp" })
  await flushPromises()
  expect(view.find("[data-provider-install]").exists()).toBe(false)
  expect(view.find("[data-provider-login]").exists()).toBe(false)
  probe.mockResolvedValue({ ...found, installable: false })
  await view.setProps({ provider })
  await flushPromises()
  expect(view.find("[data-provider-install]").exists()).toBe(false)
})

test("disabling for a connection test keeps the discovered executable", async () => {
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue(found)
  const { view } = render(probe)
  await flushPromises()
  expect(view.emitted("resolved")?.at(-1)).toEqual([found.binaryPath])
  const calls = probe.mock.calls.length
  await view.setProps({ disabled: true })
  await view.setProps({ disabled: false })
  await flushPromises()
  expect(probe).toHaveBeenCalledTimes(calls)
  expect(view.get("[data-provider-status]").text()).toContain("Not signed in")
  expect(view.emitted("resolved")?.at(-1)).toEqual([found.binaryPath])
})

test("disabling for a connection test cancels a pending probe instead of leaving the spinner", async () => {
  vi.useFakeTimers()
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue(found)
  const { view } = render(probe)
  await flushPromises()
  const calls = probe.mock.calls.length
  await view.setProps({ provider: { ...provider, env: { PATH: "/tools" } } })
  expect(view.get('[role="status"]').text()).toBe("Checking build-machine…")
  await view.setProps({ disabled: true })
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  expect(probe).toHaveBeenCalledTimes(calls)
  expect(view.get("[data-provider-status]").text()).toContain("Not signed in")
  expect(view.emitted("resolved")?.at(-1)).toEqual([found.binaryPath])
  await view.setProps({ disabled: false })
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  expect(probe).toHaveBeenCalledTimes(calls)
  expect(view.get("[data-provider-probe]").attributes("aria-disabled")).toBeUndefined()
  expect(view.get("[data-provider-login]").attributes("disabled")).toBeUndefined()
  expect(view.get("[data-provider-status]").text()).toContain("Not signed in")
})

test("a temporarily missing provider keeps the probe and rediscovers when it returns", async () => {
  vi.useFakeTimers()
  const next = { ...found, binaryPath: "/tools/codex-env" }
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValueOnce(found).mockResolvedValueOnce(next)
  const { view } = render(probe)
  await flushPromises()
  await view.setProps({ provider: null })
  expect(view.get("[data-provider-status]").text()).toContain("Not signed in")
  expect(view.emitted("resolved")?.at(-1)).toEqual([found.binaryPath])
  await view.setProps({ provider: { ...provider, env: { API_KEY: "secret" } } })
  expect(probe).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ env: { API_KEY: "secret" } }))
  expect(view.emitted("resolved")?.at(-1)).toEqual([next.binaryPath])
})

test("launch setting edits keep the resolved path until the replacement probe settles", async () => {
  vi.useFakeTimers()
  let finish!: (value: ProviderProbeResult) => void
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>()
    .mockResolvedValueOnce(found)
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const { view } = render(probe)
  await flushPromises()
  await view.setProps({ provider: { ...provider, env: { PATH: "/tools" } } })
  expect(view.emitted("resolved")?.at(-1)).toEqual([found.binaryPath])
  await vi.advanceTimersByTimeAsync(300)
  expect(view.emitted("resolved")?.at(-1)).toEqual([found.binaryPath])
  finish({ ...found, binaryPath: "/tools/codex" })
  await flushPromises()
  expect(view.emitted("resolved")?.at(-1)).toEqual(["/tools/codex"])
})

test("a detection failure is reported in the status and can be retried", async () => {
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>()
    .mockRejectedValueOnce(new Error("Provider detection timed out.")).mockResolvedValue(found)
  const { view } = render(probe)
  await flushPromises()
  expect(view.get("[data-provider-status]").attributes("data-provider-status")).toBe("error")
  expect(view.get("[data-provider-status]").text()).toBe("Couldn't check build-machineProvider detection timed out.")
  await view.get("[data-provider-probe]").trigger("click")
  await flushPromises()
  expect(view.get("[data-provider-status]").text()).toContain("Not signed in")
})


test("an installer that has already exited when its start response arrives still completes setup", async () => {
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValueOnce(missing).mockResolvedValue(found)
  const { view, install } = render(probe)
  install.mockResolvedValue({ ...terminal, status: "exited", exitCode: 0 })
  await flushPromises()
  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  expect(view.emitted("binaryPath")).toBeUndefined()
  expect(view.emitted("resolved")?.at(-1)).toEqual([found.binaryPath])
  expect(view.emitted("busy")?.at(-1)).toEqual([false])
  expect(view.get("[data-provider-login]").attributes("disabled")).toBeUndefined()
})


test("an invalid executable offers installation of a usable CLI without offering login", async () => {
  const input: AgentProviderInput = { template: "cursor", name: "Cursor", env: {} }
  const probe = vi.fn<(provider: AgentProviderInput) => Promise<ProviderProbeResult>>().mockResolvedValue({
    ...missing, status: "invalid", message: "The agent executable belongs to Grok.",
    installMessage: "Install the official Cursor CLI.",
  })
  const { view, install, login } = render(probe, input)
  await flushPromises()
  expect(view.get("[data-provider-status]").text()).toBe("Can't use this executableThe agent executable belongs to Grok.")
  expect(view.find("[data-provider-login]").exists()).toBe(false)
  await view.get("[data-provider-install]").trigger("click")
  await flushPromises()
  expect(install).toHaveBeenCalledExactlyOnceWith(input)
  expect(login).not.toHaveBeenCalled()
  expect(view.find("[data-provider-terminal]").exists()).toBe(true)
})

test("reprobes when shell environment inheritance changes", async () => {
  vi.useFakeTimers()
  const { view, probe } = render()
  await flushPromises()
  await view.setProps({ provider: { ...provider, inheritShellEnvironment: true } })
  await vi.advanceTimersByTimeAsync(300)
  expect(probe).toHaveBeenCalledTimes(2)
  expect(probe).toHaveBeenLastCalledWith({ ...provider, inheritShellEnvironment: true })
})
