import { flushPromises, mount } from "@vue/test-utils"
import { client as platformClient } from "@deskfleet/client/platform"
import { createPinia, setActivePinia } from "pinia"
import { defineComponent, onMounted } from "vue"
import { expect, test, vi } from "vitest"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import { i18n } from "../../i18n/index.ts"
import { TerminalClient, encodeTerminalBytes, type TerminalListener } from "../../services/terminal-client.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import { deferred } from "../../test/desktop-media.ts"
import LiveTerminal from "./LiveTerminal.vue"
import TerminalShellWindow from "./TerminalShellWindow.vue"

function setup(readOnly = false, independent = false, captureOutput = false) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const terminals = useTerminalsStore()
  let pending = deferred<TerminalSummary>()
  const detach = vi.fn()
  const resize = vi.fn().mockResolvedValue(null)
  const input = vi.fn().mockResolvedValue(undefined)
  let listener: TerminalListener = () => {}
  vi.spyOn(terminals, "attach").mockImplementation((_id, receive) => {
    listener = receive
    pending = deferred<TerminalSummary>()
    return {
      ready: pending.promise,
      relayDeniedReason: () => terminals.transportStatus("terminal-1").relayDeniedReason,
      input,
      resize,
      detach,
    }
  })
  vi.spyOn(terminals, "hangup").mockResolvedValue()
  const write = vi.fn<(data: Uint8Array, consumed: () => void) => void>()
  const reset = vi.fn()
  const focus = vi.fn()
  const terminal = {
    options: {},
    buffer: { active: { length: 1, viewportY: 0, baseY: 0, getLine: () => ({ isWrapped: false, length: 19, translateToString: () => "Error: invalid_grant" }) } },
  }
  const surface = defineComponent({
    name: "TerminalSurface",
    props: ["interactive", "writable"],
    emits: ["ready", "input", "resize", "title"],
    setup(_props, { emit, expose }) {
      expose({ write, reset, focus, terminal, title: (value: string) => emit("title", value) })
      onMounted(() => emit("ready", { cols: 100, rows: 30 }))
    },
    template: '<div data-surface :data-interactive="interactive" :data-writable="writable" />',
  })
  const wrapper = mount(LiveTerminal, {
    props: { terminalId: "terminal-1", readOnly, independent, captureOutput },
    global: { plugins: [pinia, i18n], stubs: { TerminalSurface: surface } },
  })
  const resolve = (status: TerminalSummary["status"] = "running", kind?: "acp") =>
    pending.resolve({ id: "terminal-1", title: "zsh", cwd: "/home/user", cols: 100, rows: 30, status, ...(kind ? { kind } : {}) })
  const reject = (error: unknown) => pending.reject(error)
  const connection = () => wrapper.emitted("connection")?.at(-1)
  return {
    pinia,
    wrapper,
    terminals,
    detach,
    input,
    resize,
    write,
    reset,
    focus,
    resolve,
    reject,
    connection,
    emit: (...args: Parameters<TerminalListener>) => listener(...args),
  }
}

test("attaches with initial dimensions, keeps writable true across replay, and acknowledges output after xterm consumes it", async () => {
  const fixture = setup()
  await flushPromises()
  expect(fixture.terminals.attach).toHaveBeenCalledWith("terminal-1", expect.any(Function), { cols: 100, rows: 30 })
  expect(fixture.wrapper.get("[data-surface]").attributes("data-writable")).toBe("true")
  expect(fixture.wrapper.get("[data-surface]").attributes("data-interactive")).toBe("false")
  expect(fixture.connection()).toEqual(["connecting", "Connecting…"])

  fixture.resolve()
  await flushPromises()
  expect(fixture.wrapper.get("[data-surface]").attributes("data-writable")).toBe("true")
  expect(fixture.wrapper.get("[data-surface]").attributes("data-interactive")).toBe("false")
  expect(fixture.connection()).toEqual(["replaying", "Restoring terminal history…"])
  expect(fixture.resize).not.toHaveBeenCalled()

  fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
  await flushPromises()
  expect(fixture.resize).not.toHaveBeenCalled()
  expect(fixture.wrapper.get("[data-surface]").attributes("data-interactive")).toBe("true")
  expect(fixture.connection()?.[0]).toBe("connected")

  fixture.emit({ kind: "reset", sessionId: "terminal-1" }, () => {})
  expect(fixture.reset).toHaveBeenCalledOnce()
  const acknowledge = vi.fn()
  fixture.emit({ kind: "output", sessionId: "terminal-1", data: "aGk=", offset: 2 }, acknowledge)
  expect(fixture.write.mock.calls[0]![0]).toEqual(new Uint8Array([104, 105]))
  expect(acknowledge).not.toHaveBeenCalled()
  fixture.write.mock.calls[0]![1]()
  expect(acknowledge).toHaveBeenCalledOnce()
  fixture.wrapper.unmount()
  expect(fixture.detach).toHaveBeenCalledOnce()
  expect(fixture.terminals.hangup).not.toHaveBeenCalled()
})

test("reports captured output only after replay, exit, and parsed writes when asked", async () => {
  const fixture = setup(false, false, true)
  await flushPromises()
  fixture.resolve()
  await flushPromises()
  const acknowledge = vi.fn()
  fixture.emit({ kind: "output", sessionId: "terminal-1", data: encodeTerminalBytes(new TextEncoder().encode("Error: invalid_grant")), offset: 19 }, acknowledge)
  fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
  fixture.emit({ kind: "exit", sessionId: "terminal-1", exitCode: 1 }, () => {})
  // The final buffer is not authoritative until xterm parses the queued output.
  expect(fixture.wrapper.emitted("settled")).toBeUndefined()
  fixture.write.mock.calls[0]![1]()
  await flushPromises()
  expect(acknowledge).toHaveBeenCalledOnce()
  expect(fixture.wrapper.emitted("settled")).toEqual([["Error: invalid_grant"]])
  expect(fixture.wrapper.vm.snapshot()).toBe("Error: invalid_grant")
  fixture.wrapper.unmount()
})

test("buffers input typed during replay and syncs dimensions changed while connecting", async () => {
  const fixture = setup()
  await flushPromises()
  const surface = fixture.wrapper.getComponent({ name: "TerminalSurface" })
  surface.vm.$emit("input", "ls")
  surface.vm.$emit("input", " -la\r")
  surface.vm.$emit("resize", { cols: 120, rows: 42 })
  expect(fixture.input).not.toHaveBeenCalled()
  expect(fixture.resize).not.toHaveBeenCalled()

  fixture.resolve()
  fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
  await flushPromises()
  expect(fixture.resize).toHaveBeenCalledExactlyOnceWith(120, 42)
  expect(fixture.input).toHaveBeenCalledExactlyOnceWith("ls -la\r")
  fixture.wrapper.unmount()
})

test("a transport error keeps writable UI mounted while marking live interactivity false and scheduling foreground recovery", async () => {
  vi.useFakeTimers()
  try {
    const fixture = setup()
    fixture.resolve()
    await flushPromises()
    fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
    await flushPromises()
    fixture.emit({ kind: "error", sessionId: "terminal-1", error: "Peer disconnected" }, () => {})
    await flushPromises()
    expect(fixture.wrapper.get("[data-surface]").attributes("data-writable")).toBe("true")
    expect(fixture.wrapper.get("[data-surface]").attributes("data-interactive")).toBe("false")
    expect(fixture.connection()).toEqual(["error", "Peer disconnected"])
    expect(fixture.wrapper.get('[role="alert"]').text()).toContain("Disconnected")
    expect(fixture.wrapper.get("details").attributes("open")).toBeUndefined()
    expect(fixture.wrapper.get("pre").text()).toBe("Peer disconnected")
    expect(fixture.terminals.attach).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_500)
    expect(fixture.terminals.attach).toHaveBeenCalledTimes(2)
    fixture.wrapper.unmount()
  } finally {
    vi.useRealTimers()
  }
})

test("resuming the page reattaches a terminal immediately after a transport error", async () => {
  const fixture = setup()
  fixture.resolve()
  await flushPromises()
  fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
  fixture.emit({ kind: "error", sessionId: "terminal-1", error: "Peer disconnected" }, () => {})
  await flushPromises()
  expect(fixture.terminals.attach).toHaveBeenCalledOnce()

  window.dispatchEvent(new Event("online"))
  await flushPromises()
  expect(fixture.terminals.attach).toHaveBeenCalledTimes(2)
  fixture.wrapper.unmount()
})

test("a sibling relay denial does not relabel this terminal's error or suppress its reconnect", async () => {
  const fixture = setup()
  fixture.resolve()
  await flushPromises()
  fixture.terminals.relayDeniedReason = "turn_quota_exhausted"
  vi.spyOn(fixture.terminals, "transportStatus").mockReturnValue({ state: "error", error: "Peer disconnected" })
  fixture.emit({ kind: "error", sessionId: "terminal-1", error: "Peer disconnected" }, () => {})
  await flushPromises()
  expect(fixture.wrapper.get('[role="alert"]').text()).not.toContain(i18n.global.t("errors.turn_quota_exhausted.title"))
  window.dispatchEvent(new Event("online"))
  await flushPromises()
  expect(fixture.terminals.attach).toHaveBeenCalledTimes(2)
  fixture.wrapper.unmount()
})

test("a displayed relay failure keeps its cause when another terminal refresh clears shared errors", async () => {
  const fixture = setup()
  fixture.resolve()
  await flushPromises()
  fixture.terminals.relayDeniedReason = "turn_quota_exhausted"
  fixture.emit({ kind: "error", sessionId: "terminal-1", error: "Relay unavailable" }, () => {})
  await flushPromises()
  expect(fixture.wrapper.get('[role="alert"]').text()).toContain(i18n.global.t("errors.turn_quota_exhausted.title"))
  fixture.terminals.relayDeniedReason = undefined
  await flushPromises()
  expect(fixture.wrapper.get('[role="alert"]').text()).toContain(i18n.global.t("errors.turn_quota_exhausted.title"))
  const calls = vi.mocked(fixture.terminals.attach).mock.calls.length
  window.dispatchEvent(new Event("online"))
  await flushPromises()
  expect(fixture.terminals.attach).toHaveBeenCalledTimes(calls)
  fixture.wrapper.unmount()
})

test("a setup-time relay denial is not retried after the shared reason clears", async () => {
  const fixture = setup()
  fixture.terminals.relayDeniedReason = "turn_quota_exhausted"
  fixture.reject(new Error("Relay unavailable"))
  await flushPromises()
  expect(fixture.connection()).toEqual(["error", "Relay unavailable"])
  fixture.terminals.relayDeniedReason = undefined
  const calls = vi.mocked(fixture.terminals.attach).mock.calls.length
  window.dispatchEvent(new Event("online"))
  await flushPromises()
  expect(fixture.terminals.attach).toHaveBeenCalledTimes(calls)
  fixture.wrapper.unmount()
})

test("an archived context replays retained output without resizing or accepting input", async () => {
  const fixture = setup(true)
  await flushPromises()
  expect(fixture.terminals.attach).toHaveBeenCalledWith("terminal-1", expect.any(Function), {})
  expect(fixture.wrapper.get("[data-surface]").attributes("data-writable")).toBe("false")
  fixture.resolve("interrupted")
  await flushPromises()
  fixture.emit({ kind: "output", sessionId: "terminal-1", data: "aGk=", offset: 2 }, () => {})
  fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
  await flushPromises()
  fixture.wrapper.getComponent({ name: "TerminalSurface" }).vm.$emit("input", "blocked")
  expect(fixture.write).toHaveBeenCalled()
  expect(fixture.resize).not.toHaveBeenCalled()
  expect(fixture.input).not.toHaveBeenCalled()
  expect(fixture.wrapper.get("[data-surface]").attributes("data-interactive")).toBe("false")
  fixture.wrapper.unmount()
})

test("an ACP terminal remains read only even when its enclosing panel is interactive", async () => {
  const fixture = setup()
  const surface = fixture.wrapper.getComponent({ name: "TerminalSurface" })
  surface.vm.$emit("input", "queued before summary")
  fixture.resolve("running", "acp")
  await flushPromises()
  fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
  await flushPromises()
  surface.vm.$emit("input", "pasted command\r")
  surface.vm.$emit("resize", { cols: 120, rows: 40 })
  expect(fixture.resize).not.toHaveBeenCalled()
  expect(fixture.input).not.toHaveBeenCalled()
  expect(surface.props("writable")).toBe(false)
  expect(surface.props("interactive")).toBe(false)
  fixture.wrapper.unmount()
})

test("embedded views of the same ACP terminal use independent peers and leave its process running", async () => {
  const summary: TerminalSummary = { id: "terminal-1", title: "command", cwd: "/code", cols: 80, rows: 24, status: "running", kind: "acp" }
  vi.spyOn(platformClient.terminal, "dial").mockResolvedValue(summary)
  const call = vi.spyOn(TerminalClient.prototype, "call").mockResolvedValue(summary)
  const listeners = new Map<TerminalClient, TerminalListener>()
  const detach = vi.fn()
  vi.spyOn(TerminalClient.prototype, "subscribe").mockImplementation(function (this: TerminalClient, _id, listener) {
    listeners.set(this, listener)
    return detach
  })
  const close = vi.spyOn(TerminalClient.prototype, "close")

  const pinia = createPinia()
  setActivePinia(pinia)
  const writeFirst = vi.fn<(data: Uint8Array, consumed: () => void) => void>()
  const writeSecond = vi.fn<(data: Uint8Array, consumed: () => void) => void>()
  const makeSurface = (writeFn: typeof writeFirst) => defineComponent({
    name: "TerminalSurface",
    props: ["interactive", "writable"],
    emits: ["ready", "input", "resize", "title"],
    setup(_props, { emit, expose }) {
      expose({ write: writeFn, reset: vi.fn(), focus: vi.fn() })
      onMounted(() => emit("ready", { cols: 80, rows: 24 }))
    },
    template: "<div data-surface />",
  })
  const first = mount(LiveTerminal, {
    props: { terminalId: "terminal-1", readOnly: true, independent: true },
    global: { plugins: [pinia, i18n], stubs: { TerminalSurface: makeSurface(writeFirst) } },
  })
  const second = mount(LiveTerminal, {
    props: { terminalId: "terminal-1", readOnly: true, independent: true },
    global: { plugins: [pinia, i18n], stubs: { TerminalSurface: makeSurface(writeSecond) } },
  })
  await flushPromises()
  expect(listeners.size).toBe(2)
  const firstReceive = [...listeners.values()][0]!
  const acknowledge = vi.fn()
  firstReceive({ kind: "output", sessionId: "terminal-1", data: "aGk=", offset: 2 }, acknowledge)
  expect(writeFirst).toHaveBeenCalledOnce()
  expect(writeSecond).not.toHaveBeenCalled()
  writeFirst.mock.calls[0]![1]()
  expect(acknowledge).toHaveBeenCalledOnce()
  for (const receive of listeners.values()) {
    receive({ kind: "ready", sessionId: "terminal-1" }, () => {})
    receive({ kind: "exit", sessionId: "terminal-1", exitCode: 0 }, () => {})
  }
  await flushPromises()
  expect(first.emitted("connection")?.at(-1)).toEqual(["ended", "Process exited (0)"])
  expect(second.emitted("connection")?.at(-1)).toEqual(["ended", "Process exited (0)"])
  expect(call.mock.calls.map(([method]) => method)).toEqual(["attach", "attach"])
  first.unmount()
  second.unmount()
  expect(close).toHaveBeenCalledTimes(2)
  expect(detach).toHaveBeenCalledTimes(2)
})

test("TerminalShellWindow stays writable before agent session archiveState finishes loading", () => {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fleet = useFleetStore()
  const agents = useAgentSessionsStore()
  vi.spyOn(fleet, "findTerminal").mockReturnValue({
    machine: { id: "m1", name: "mac", local: true, online: true, desktop: true, terminals: [], sessions: [], workspaces: [] },
    session: { id: "s1", title: "Session" },
    terminal: { id: "terminal-1", title: "zsh", cwd: "/work" },
  })
  const liveStub = defineComponent({
    name: "LiveTerminal",
    props: ["terminalId", "readOnly"],
    template: '<div data-live :data-readonly="readOnly" />',
  })
  const wrapper = mount(TerminalShellWindow, {
    props: { terminalId: "terminal-1" },
    global: { plugins: [pinia, i18n], stubs: { LiveTerminal: liveStub } },
  })
  expect(wrapper.get("[data-live]").attributes("data-readonly")).toBe("false")

  agents.sessions["s1"] = {
    id: "s1",
    provider: "codex",
    title: "Session",
    context: "directory",
    lifecycle: "ready",
    archiveState: "archived",
    lastEventSeq: "1",
    createdAt: "",
    updatedAt: "",
  }
  return flushPromises().then(() => {
    expect(wrapper.get("[data-live]").attributes("data-readonly")).toBe("true")
    wrapper.unmount()
  })
})

test("an unknown exit code stays unknown and interrupted history is read-only", async () => {
  const ended = setup()
  ended.resolve()
  await flushPromises()
  ended.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
  ended.emit({ kind: "exit", sessionId: "terminal-1" }, () => {})
  await flushPromises()
  expect(ended.connection()).toEqual(["ended", "Process ended"])
  expect(ended.wrapper.get("[data-surface]").attributes("data-writable")).toBe("false")
  ended.wrapper.unmount()
  const interrupted = setup()
  interrupted.resolve("interrupted")
  await flushPromises()
  interrupted.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
  await flushPromises()
  expect(interrupted.connection()?.[0]).toBe("ended")
  expect(interrupted.connection()?.[1]).toContain("Shell interrupted")
  expect(interrupted.wrapper.get("[data-surface]").attributes("data-writable")).toBe("false")
  expect(interrupted.wrapper.get("[data-surface]").attributes("data-interactive")).toBe("false")
  expect(interrupted.resize).not.toHaveBeenCalled()
  interrupted.wrapper.unmount()
})

test("the title the running program sets is passed to the tab", async () => {
  const fixture = setup()
  await flushPromises()
  await fixture.wrapper.getComponent({ name: "TerminalSurface" }).vm.$emit("title", "vim README.md")
  expect(fixture.wrapper.emitted("title")).toEqual([["vim README.md"]])
  fixture.wrapper.unmount()
})

test("a late attachment response does not resize or focus a terminal after its view has left", async () => {
  const fixture = setup()
  fixture.wrapper.unmount()
  fixture.resolve()
  await flushPromises()
  expect(fixture.detach).toHaveBeenCalledOnce()
  expect(fixture.resize).not.toHaveBeenCalled()
  expect(fixture.focus).not.toHaveBeenCalled()
})

test("reports its connection in the supported Chinese locale", async () => {
  const previousLocale = i18n.global.locale.value
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  try {
    const fixture = setup()
    try {
      await flushPromises()
      expect(fixture.connection()).toEqual(["connecting", "连接中…"])
      expect(fixture.wrapper.find("[data-surface]").exists()).toBe(true)
    } finally { fixture.wrapper.unmount() }
  } finally { i18n.global.locale.value = previousLocale }
})

test("an exit delivered before attachment completes is not overwritten by a stale running summary", async () => {
  const fixture = setup()
  await flushPromises()
  fixture.emit({ kind: "exit", sessionId: "terminal-1", exitCode: 0 }, () => {})
  fixture.resolve()
  fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
  await flushPromises()
  expect(fixture.connection()).toEqual(["ended", "Process exited (0)"])
  expect(fixture.wrapper.get("[data-surface]").attributes("data-writable")).toBe("false")
  expect(fixture.wrapper.get("[data-surface]").attributes("data-interactive")).toBe("false")
  fixture.wrapper.unmount()
})

test("resize events collapse into the latest size and leave with the view", async () => {
  const fixture = setup()
  try {
    fixture.resolve()
    await flushPromises()
    fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
    await flushPromises()
    fixture.resize.mockClear()
    vi.useFakeTimers()
    const surface = fixture.wrapper.getComponent({ name: "TerminalSurface" })
    await surface.vm.$emit("resize", { cols: 110, rows: 40 })
    await surface.vm.$emit("resize", { cols: 120, rows: 50 })
    expect(fixture.resize).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(99)
    expect(fixture.resize).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fixture.resize).toHaveBeenCalledExactlyOnceWith(120, 50)
    fixture.resize.mockClear()
    await surface.vm.$emit("resize", { cols: 130, rows: 60 })
    fixture.wrapper.unmount()
    await vi.advanceTimersByTimeAsync(100)
    expect(fixture.resize).not.toHaveBeenCalled()
  } finally {
    fixture.wrapper.unmount()
    vi.useRealTimers()
  }
})

test("eviction by another viewer detaches cleanly, stops auto-retries, and lets the user take control back", async () => {
  vi.useFakeTimers()
  try {
    const fixture = setup()
    fixture.resolve()
    await flushPromises()
    fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
    await flushPromises()

    fixture.emit({ kind: "evicted", sessionId: "terminal-1" }, () => {})
    await flushPromises()
    expect(fixture.detach).toHaveBeenCalledTimes(1)
    expect(fixture.connection()).toEqual(["disconnected", i18n.global.t("terminal.takenOver")])
    expect(fixture.wrapper.get('[role="alert"]').text()).toContain(i18n.global.t("terminal.takenOver"))
    expect(fixture.wrapper.get('[role="alert"]').text()).toContain(i18n.global.t("terminal.takenOverDescription"))
    expect(fixture.wrapper.get("[data-surface]").attributes("data-interactive")).toBe("false")

    // Backoff timers, connection resume events, and stray typing must not auto-retry or queue input.
    await vi.advanceTimersByTimeAsync(60_000)
    window.dispatchEvent(new Event("online"))
    fixture.wrapper.getComponent({ name: "TerminalSurface" }).vm.$emit("input", "blocked")
    await flushPromises()
    expect(fixture.terminals.attach).toHaveBeenCalledTimes(1)

    const takeover = fixture.wrapper.get("[data-terminal-takeover]")
    expect(takeover.text()).toContain(i18n.global.t("terminal.takeOver"))
    await takeover.trigger("click")
    await flushPromises()
    expect(fixture.terminals.attach).toHaveBeenCalledTimes(2)
    expect(fixture.terminals.attach).toHaveBeenLastCalledWith("terminal-1", expect.any(Function), { cols: 100, rows: 30 })

    fixture.resolve()
    fixture.emit({ kind: "ready", sessionId: "terminal-1" }, () => {})
    await flushPromises()
    expect(fixture.wrapper.find("[data-terminal-takeover]").exists()).toBe(false)
    expect(fixture.wrapper.get("[data-surface]").attributes("data-interactive")).toBe("true")
    expect(fixture.input).not.toHaveBeenCalled()
    fixture.wrapper.unmount()
  } finally {
    vi.useRealTimers()
  }
})
