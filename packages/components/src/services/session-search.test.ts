import { describe, expect, test, vi } from "vitest"
import { agentInput } from "../test/agent.ts"
import type { TranscriptEntry } from "./agent-conversation.ts"
import {
  applySessionSearchHighlights, computeSessionSearchMarkers, isWholeWordMatch, MAX_SESSION_SEARCH_MATCHES,
  searchTranscript, SESSION_SEARCH_HIGHLIGHT_ALL, SESSION_SEARCH_MARKER_BUCKETS, sessionSearchHighlightNames,
} from "./session-search.ts"

test("a dense DOM walk yields, discards stale work and reuses unchanged rows across navigation", async () => {
  const highlights = new Map<string, { ranges: Range[] }>()
  class FakeHighlight { ranges: Range[]; constructor(...ranges: Range[]) { this.ranges = ranges } }
  vi.stubGlobal("Highlight", FakeHighlight)
  vi.stubGlobal("CSS", { highlights })
  const yielded = Promise.withResolvers<void>()
  const postTask = vi.fn(() => yielded.promise)
  vi.stubGlobal("scheduler", { postTask })
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(5)
  const container = document.createElement("div")
  container.innerHTML = '<div data-conversation-entry="1">a<span>b</span>ab</div>'
  const row = container.firstElementChild as HTMLElement
  row.append("ab".repeat(1024))
  const cache = new WeakMap<HTMLElement, Range[]>()
  let active = true
  try {
    const stale = applySessionSearchHighlights(container, /ab/g, false, cache, () => active)
    expect(postTask).toHaveBeenCalledOnce()
    active = false
    yielded.resolve()
    expect(await stale).toBe(false)
    expect(highlights.size).toBe(0)
    expect(cache.has(row)).toBe(false)
    await applySessionSearchHighlights(container, /ab/g, false, cache, () => true)
    const first = highlights.get(SESSION_SEARCH_HIGHLIGHT_ALL)!.ranges
    expect(first).toHaveLength(1026)
    expect(first[0]!.toString()).toBe("ab")
    expect(first[1]!.startOffset).toBe(0)
    await applySessionSearchHighlights(container, /ab/g, false, cache, () => true)
    expect(highlights.get(SESSION_SEARCH_HIGHLIGHT_ALL)!.ranges[0]).toBe(first[0])
    row.textContent = "ab".repeat(MAX_SESSION_SEARCH_MATCHES + 1)
    await applySessionSearchHighlights(container, /ab/g, false, new WeakMap(), () => true)
    expect(highlights.get(SESSION_SEARCH_HIGHLIGHT_ALL)!.ranges).toHaveLength(MAX_SESSION_SEARCH_MATCHES)
  } finally { clock.mockRestore(); vi.unstubAllGlobals() }
})

const defaults = { caseSensitive: false, wholeWord: false, regex: false }

const sampleTranscript = (): TranscriptEntry[] => [
  {
    id: "input-1", kind: "input",
    input: agentInput({ id: "1", content: [
      { type: "text", text: "Please investigate Foo and food in foo.ts" },
      { type: "resource", resource: { uri: "deskfleet://pasted-text/1", text: "pasted needle line" } },
    ] }),
  },
  {
    id: "response-1", kind: "response", turnId: "turn-1", turn: { id: "turn-1", state: "completed", error: "Fatal foo error" }, live: false, last: true,
    steps: [
      { id: "thought-1", kind: "message", role: "thought", content: [{ type: "text", text: "Thinking about secret needle inside thought" }] },
      {
        id: "tool-1", kind: "tool",
        tool: {
          toolCallId: "tc-1", title: "Read foo.ts", kind: "read", status: "completed",
          locations: [{ path: "src/foo.ts", line: 42 }], rawInput: { query: "needle-input" },
          content: [{ type: "diff", path: "src/foo.ts", oldText: "old needle", newText: "new needle" }, { type: "terminal", terminalId: "term-1" }],
          terminals: { "term-1": { terminalId: "term-1", output: "terminal needle output", status: "exited", exitCode: 0 } },
        },
      },
      {
        id: "subagent-1", kind: "subagent", session: { sessionId: "sub-1", title: "Subagent worker", description: "Checks needle" },
        steps: [{ id: "sub-msg-1", kind: "message", role: "assistant", content: [{ type: "text", text: "Nested subagent needle" }] }],
      },
      { id: "answer-1", kind: "message", role: "assistant", content: [{ type: "text", text: "Final answer: foo fixed." }] },
    ],
  },
]

describe("searchTranscript", () => {
  test("finds matches across inputs, pasted resources, thoughts, tool details, and subagents", () => {
    const { matches, invalidRegex, capped } = searchTranscript(sampleTranscript(), "needle", defaults)
    expect({ invalidRegex, capped }).toEqual({ invalidRegex: false, capped: false })
    expect(matches.map(m => [m.entryId, m.disclosureKey])).toEqual([
      ["input-1", "pasted:input-1:1"], ["thought-1", undefined], ["tool-1", undefined], ["tool-1", undefined],
      ["tool-1", undefined], ["tool-1", undefined], ["subagent-1", undefined], ["sub-msg-1", undefined],
    ])
    expect(matches.filter(m => m.entryId === "tool-1").map(m => m.occurrenceInEntry)).toEqual([0, 1, 2, 3])
  })

  test("supports case-sensitive, whole-word, regex, invalid/zero-length regex, and Unicode boundaries", () => {
    const entries: TranscriptEntry[] = [{ id: "input-1", kind: "input", input: agentInput({ id: "1", content: [{ type: "text", text: "中 Foo foo food foobar f.o" }] }) }]
    expect(searchTranscript(entries, "foo", defaults).matches).toHaveLength(4)
    expect(searchTranscript(entries, "foo", { ...defaults, caseSensitive: true }).matches).toHaveLength(3)
    expect(searchTranscript(entries, "foo", { ...defaults, wholeWord: true }).matches.map(m => m.text)).toEqual(["Foo", "foo"])
    expect(searchTranscript(entries, "foo", { ...defaults, caseSensitive: true, wholeWord: true }).matches.map(m => m.text)).toEqual(["foo"])
    expect(searchTranscript(entries, "f.o", { ...defaults, regex: true }).matches.map(m => m.text)).toEqual(["Foo", "foo", "foo", "foo", "f.o"])
    expect(searchTranscript(entries, "f.o", { ...defaults, regex: true, wholeWord: true }).matches.map(m => m.text)).toEqual(["Foo", "foo", "f.o"])
    expect(searchTranscript(entries, "[", { ...defaults, regex: true })).toEqual({ matches: [], invalidRegex: true, capped: false })
    expect(searchTranscript(entries, "^", { ...defaults, regex: true })).toEqual({ matches: [], invalidRegex: false, capped: false })
    expect([isWholeWordMatch("中 foo bar", 2, 5), isWholeWordMatch("food", 0, 3), isWholeWordMatch("use C++ now", 4, 7), isWholeWordMatch("foo-bar", 0, 3), isWholeWordMatch("foo_bar", 0, 3)]).toEqual([true, false, true, true, false])
  })
})

describe("computeSessionSearchMarkers", () => {
  test("estimates vertical positions from default and cached row heights and preserves active match", () => {
    const entries = sampleTranscript()
    const matches = [
      { index: 0, rowId: "input-1", entryId: "input-1", occurrenceInEntry: 0, text: "foo" },
      { index: 1, rowId: "response-1", entryId: "thought-1", occurrenceInEntry: 0, text: "foo" },
      { index: 2, rowId: "response-1", entryId: "answer-1", occurrenceInEntry: 0, text: "foo" },
    ]
    expect(computeSessionSearchMarkers([], matches, 0)).toEqual([])
    expect(computeSessionSearchMarkers(entries, [], 0)).toEqual([])

    // Default estimates: input = 80, response = 384 (total 464); centers at 40 (8.62%) and 272 (58.62%).
    expect(computeSessionSearchMarkers(entries, matches, 2)).toEqual([
      { position: 8.62, active: false, matchIndex: 0 },
      { position: 58.62, active: true, matchIndex: 2 },
    ])

    // Cached row heights override defaults; non-positive values fall back to estimates.
    const heights = new Map([["input-1", 200], ["response-1", 600]])
    expect(computeSessionSearchMarkers(entries, matches, 0, heights)).toEqual([
      { position: 12.5, active: true, matchIndex: 0 },
      { position: 62.5, active: false, matchIndex: 1 },
    ])
    expect(computeSessionSearchMarkers(entries, matches, 1, new Map([["input-1", 0], ["response-1", -10]]))).toEqual([
      { position: 8.62, active: false, matchIndex: 0 },
      { position: 58.62, active: true, matchIndex: 1 },
    ])
  })

  test("buckets dense matches to cap rendered markers while keeping the active match", () => {
    const entries: TranscriptEntry[] = Array.from({ length: 400 }, (_, i) => ({
      id: `input-${i}`,
      kind: "input",
      input: agentInput({ id: String(i), content: [{ type: "text", text: `needle ${i}` }] }),
    }))
    const { matches } = searchTranscript(entries, "needle", defaults)
    expect(matches).toHaveLength(400)

    const markers = computeSessionSearchMarkers(entries, matches, 253)
    expect(markers.length).toBeLessThanOrEqual(SESSION_SEARCH_MARKER_BUCKETS)
    expect(markers.filter(m => m.active)).toHaveLength(1)
    expect(markers.find(m => m.active)?.matchIndex).toBe(253)
  })
})

test("highlight names stay global without a scope and namespace per pane id", () => {
  expect(sessionSearchHighlightNames()).toEqual({ all: "session-search-results", active: "session-search-active" })
  expect(sessionSearchHighlightNames("session-1")).toEqual({ all: "session-search-results--session-1", active: "session-search-active--session-1" })
  expect(sessionSearchHighlightNames("pane/a")).toEqual({ all: "session-search-results--pane_a", active: "session-search-active--pane_a" })
})
