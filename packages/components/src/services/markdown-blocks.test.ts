import { expect, test } from "vitest"
import { markdownBlockMatches, markdownBlockRanges, markdownSourceLines } from "./markdown-blocks.ts"

test("lists top-level blocks with 1-based line ranges and heading depth", () => {
  const blocks = markdownBlockRanges("# Title\n\nfirst para\nline two\n\n## Sub\n\n- a\n- b\n\n```js\ncode\n```\n\ntail\n")
  expect(blocks.map(block => [block.type, block.startLine, block.endLine])).toEqual([
    ["heading_open", 1, 1],
    ["paragraph_open", 3, 4],
    ["heading_open", 6, 6],
    ["bullet_list_open", 8, 9],
    ["fence", 11, 13],
    ["paragraph_open", 15, 15],
  ])
  expect(blocks[0]?.heading).toEqual({ level: 1, text: "Title" })
  expect(blocks[2]?.heading).toEqual({ level: 2, text: "Sub" })
  expect(blocks[1]?.heading).toBeUndefined()
})

test("keeps setext headings, CRLF endings, and a missing trailing newline aligned", () => {
  const blocks = markdownBlockRanges("Title\r\n=====\r\n\r\nbody")
  expect(blocks.map(block => [block.type, block.startLine, block.endLine])).toEqual([
    ["heading_open", 1, 2],
    ["paragraph_open", 4, 4],
  ])
  expect(blocks[0]?.heading).toEqual({ level: 1, text: "Title" })
})

test("does not report fenced code contents as document blocks", () => {
  const blocks = markdownBlockRanges("```md\n# not a heading\n\nparagraph\n```\n")
  expect(blocks.map(block => [block.type, block.startLine, block.endLine])).toEqual([["fence", 1, 5]])
})

test("preserves source lines for comment payloads", () => {
  const text = "# Plan\n\nShip it.\n\n```ts\nconst a = 1\n```\n"
  expect(markdownSourceLines(text).slice(2, 3)).toEqual(["Ship it."])
})

test("accepts diagrams rendered from fenced blocks but rejects unrelated node types", () => {
  expect(markdownBlockMatches("fence", "mermaid")).toBe(true)
  expect(markdownBlockMatches("fence", "code_block")).toBe(true)
  expect(markdownBlockMatches("heading_open", "heading")).toBe(true)
  expect(markdownBlockMatches("heading_open", "paragraph")).toBe(false)
  expect(markdownBlockMatches("paragraph_open", undefined)).toBe(false)
})
