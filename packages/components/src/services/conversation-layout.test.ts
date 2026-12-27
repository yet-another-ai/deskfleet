import { expect, test } from "vitest"
import { agentInput } from "../test/agent.ts"
import type { ConversationResponse, ConversationStep } from "./agent-conversation.ts"
import { estimateConversationRowHeight } from "./conversation-layout.ts"

function answer(text: string, ...work: ConversationStep[]): ConversationResponse {
  return {
    kind: "response", id: "response", live: false, last: true, turn: { id: "turn", state: "completed" },
    steps: [...work, { kind: "message", id: "final", role: "assistant", content: [{ type: "text", text }] }],
  }
}

test("a long answer reserves room before mounting without counting folded work", () => {
  const text = "A short paragraph.\n\n".repeat(700)
  const short = estimateConversationRowHeight(answer("Done"), 720)
  const long = estimateConversationRowHeight(answer(text), 720)
  expect(long).toBeGreaterThan(15_000)
  expect(long).toBeLessThan(25_000)
  const folded = answer("Done", { kind: "message", id: "progress", role: "assistant", content: [{ type: "text", text }] })
  expect(estimateConversationRowHeight(folded, 720)).toBe(short)
})

test("narrower transcripts and wide characters reserve more lines", () => {
  const latin = answer("a".repeat(500))
  const wide = answer("字".repeat(500))
  expect(estimateConversationRowHeight(latin, 320)).toBeGreaterThan(estimateConversationRowHeight(latin, 720))
  expect(estimateConversationRowHeight(wide, 720)).toBeGreaterThan(estimateConversationRowHeight(latin, 720))
})

test("a large pasted prompt only reserves its initially visible page", () => {
  const prompt = (text: string) => estimateConversationRowHeight({
    kind: "input", id: "input", input: agentInput({ content: [{ type: "text", text }] }),
  }, 600)
  expect(prompt("line\n".repeat(100_000))).toBe(prompt("line\n".repeat(10_000)))
  expect(prompt("line\n".repeat(10_000))).toBeGreaterThan(prompt("line"))
})
