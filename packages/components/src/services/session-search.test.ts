import { describe, expect, test } from "vitest"
import { agentInput } from "../test/agent.ts"
import type { TranscriptEntry } from "./agent-conversation.ts"
import { isWholeWordMatch, searchTranscript } from "./session-search.ts"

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
