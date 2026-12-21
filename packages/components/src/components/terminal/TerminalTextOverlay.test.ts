import { flushPromises, mount } from "@vue/test-utils"
import { resolveTerminalTheme } from "@deskfleet/client/terminal-theme"
import { Terminal } from "@xterm/xterm"
import { afterEach, expect, test, vi } from "vitest"
import { markRaw } from "vue"
import { i18n } from "../../i18n/index.ts"
import { extractTerminalBufferText } from "./terminal-buffer.ts"
import TerminalTextOverlay from "./TerminalTextOverlay.vue"

const terminals: Terminal[] = []

async function createTerminal(data: string, cols = 40, rows = 6): Promise<Terminal> {
  const terminal = markRaw(new Terminal({ allowProposedApi: true, cols, rows }))
  terminals.push(terminal)
  await new Promise<void>(resolve => terminal.write(data, resolve))
  return terminal
}

afterEach(() => {
  while (terminals.length) terminals.pop()!.dispose()
})

test("rejoins soft-wrapped buffer rows into logical lines and trims trailing empty rows", async () => {
  const terminal = await createTerminal("echo 'https://example.com/very/long/path'\r\nsecond line   \r\n   \r\n", 20, 4)

  const snapshot = extractTerminalBufferText(terminal)
  expect(snapshot.lines).toEqual(["echo 'https://example.com/very/long/path'", "second line"])
  expect(snapshot.text).toBe("echo 'https://example.com/very/long/path'\nsecond line")
  expect(snapshot.atBottom).toBe(true)
})

test("preserves ANSI palette, 256-color, RGB, inverse, and wide chars across soft-wrapped rows", async () => {
  const theme = resolveTerminalTheme("dracula")
  const terminal = await createTerminal(
    "\x1b[1;31mER\x1b[0m\x1b[3;4;38;2;18;52;86m中文\x1b[0m\x1b[2;38;5;196;48;5;236m!\x1b[0m\r\n\x1b[7mIN\x1b[0m",
    4,
    5,
  )

  const snapshot = extractTerminalBufferText(terminal, theme)
  expect(snapshot.text).toBe("ER中文!\nIN")
  expect(snapshot.styledLines).toEqual([
    [
      { text: "ER", style: { color: theme.brightRed, fontWeight: "700" } },
      { text: "中文", style: { color: "#123456", fontStyle: "italic", textDecorationLine: "underline" } },
      { text: "!", style: { color: "#ff0000", backgroundColor: "#303030", opacity: 0.65 } },
    ],
    [{ text: "IN", style: { color: theme.background, backgroundColor: theme.foreground } }],
  ])

  const wrapper = mount(TerminalTextOverlay, {
    props: { terminal, fontFamily: "monospace", theme },
    global: { plugins: [i18n] },
  })
  await flushPromises()

  const textEl = wrapper.get("[data-terminal-overlay-text]")
  expect(textEl.findAll("[data-terminal-overlay-line]").map(el => el.text())).toEqual(["ER中文!", "IN"])
  expect(textEl.findAll("span").map(s => s.text())).toEqual(["ER", "中文", "!", "IN"])
  wrapper.unmount()
})

test("renders selectable terminal text, isolates touch gestures, copies text, and closes on Escape", async () => {
  const copy = vi.spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Write denied"))
    .mockResolvedValueOnce()
  const parentTouch = vi.fn()
  const host = document.createElement("div")
  host.addEventListener("touchstart", parentTouch)
  document.body.appendChild(host)

  const wrapper = mount(TerminalTextOverlay, {
    attachTo: host,
    props: {
      terminal: await createTerminal("line one\r\nline two"),
      fontFamily: "monospace",
      theme: resolveTerminalTheme("deskfleet"),
    },
    global: { plugins: [i18n] },
  })
  await flushPromises()

  expect(wrapper.findAll("[data-terminal-overlay-line]").map(el => el.text())).toEqual(["line one", "line two"])
  await wrapper.get("[data-terminal-text-overlay]").trigger("touchstart")
  expect(parentTouch).not.toHaveBeenCalled()

  await wrapper.get("[data-terminal-overlay-copy]").trigger("click")
  await flushPromises()
  expect(copy).toHaveBeenLastCalledWith("line one\nline two")
  expect(wrapper.get('[role="status"]').text()).toContain("Could not copy")

  await wrapper.get("[data-terminal-overlay-copy]").trigger("click")
  await flushPromises()
  expect(wrapper.get('[role="status"]').text()).toContain("Copied")

  await wrapper.get("[data-terminal-text-overlay]").trigger("keydown", { key: "Escape" })
  expect(wrapper.emitted("close")).toHaveLength(1)

  wrapper.unmount()
  host.remove()
})

test("tracks viewportY and wrapped anchorRowOffset when scrolled mid-line", async () => {
  // 10 columns: first logical line wraps across 3 buffer rows (0..2), followed by 6 short lines (3..8).
  const terminal = await createTerminal(
    "0123456789abcdefghij12345\r\nline-1\r\nline-2\r\nline-3\r\nline-4\r\nline-5\r\nline-6",
    10,
    4,
  )
  terminal.scrollToLine(1)

  const snapshot = extractTerminalBufferText(terminal)
  expect(snapshot.viewportY).toBe(1)
  expect(snapshot.anchorLine).toBe(0)
  expect(snapshot.anchorRowOffset).toBe(1)
  expect(snapshot.atBottom).toBe(false)
})

test("aligns row height and scrolled anchor synchronously on mount, and defers text selection until entry touch releases", async () => {
  const terminal = await createTerminal(
    Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\r\n"),
    40,
    5,
  )
  terminal.scrollToLine(4)
  const host = document.createElement("div")
  document.body.appendChild(host)
  try {
    // Stub an xterm screen element (5 rows * 18px = 90px tall).
    const xtermHost = document.createElement("div")
    const xtermScreen = document.createElement("div")
    xtermScreen.className = "xterm-screen"
    xtermHost.appendChild(xtermScreen)
    Object.defineProperty(terminal, "element", { value: xtermHost, configurable: true })

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.className === "xterm-screen") return new DOMRect(12, 60, 320, 90)
      if (this.hasAttribute("data-terminal-overlay-scroller")) return new DOMRect(0, 60, 344, 200)
      if (this.getAttribute("data-terminal-overlay-line") === "4") return new DOMRect(12, 144, 80, 18)
      return new DOMRect(0, 0, 0, 0)
    })

    try {
      const mounted = mount(TerminalTextOverlay, {
        attachTo: host,
        props: {
          terminal,
          fontFamily: "monospace",
          theme: resolveTerminalTheme("deskfleet"),
          awaitingEntryRelease: true,
        },
        global: { plugins: [i18n] },
      })
      const overlay = mounted.get("[data-terminal-text-overlay]")
      const pre = mounted.get("[data-terminal-overlay-text]")
      const sc = mounted.get("[data-terminal-overlay-scroller]").element as HTMLElement

      expect((pre.element as HTMLElement).style.lineHeight).toBe("18px")
      // contentY = 144 - 60 = 84; paddingTop = 0 under jsdom => scrollTop = 84 synchronously on mount.
      expect(sc.scrollTop).toBe(84)
      expect(overlay.classes()).toContain("select-none")
      expect(pre.classes()).toContain("select-none")

      await mounted.setProps({ awaitingEntryRelease: false })
      expect(overlay.classes()).not.toContain("select-none")
      expect(pre.classes()).toContain("select-text")
      mounted.unmount()
    } finally {
      rectSpy.mockRestore()
    }
  } finally {
    host.remove()
  }
})
