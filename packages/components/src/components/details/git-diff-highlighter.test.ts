import { afterEach, expect, test } from "vitest"
import { gitDiffHighlighter } from "./git-diff-highlighter.ts"

const defaultMaxLines = gitDiffHighlighter.maxLineToIgnoreSyntax
const defaultIgnoreList = [...gitDiffHighlighter.ignoreSyntaxHighlightList]

afterEach(() => {
  gitDiffHighlighter.setMaxLineToIgnoreSyntax(defaultMaxLines)
  gitDiffHighlighter.setIgnoreSyntaxHighlightList(defaultIgnoreList)
})

test("enforces the syntax line limit inside getAST", () => {
  expect(gitDiffHighlighter.getAST("const value = 1", "value.ts", "ts")).toBeTruthy()
  gitDiffHighlighter.setMaxLineToIgnoreSyntax(2)
  expect(gitDiffHighlighter.getAST("1\n2\n3", "value.ts", "ts")).toBeUndefined()
  expect(gitDiffHighlighter.getAST("1\n2", "value.ts", "ts")).toBeTruthy()
})

test("enforces exact and pattern file ignores inside getAST", () => {
  gitDiffHighlighter.setIgnoreSyntaxHighlightList(["secret.ts", /\.min\.js$/u])
  expect(gitDiffHighlighter.ignoreSyntaxHighlightList).toEqual(["secret.ts", /\.min\.js$/u])
  expect(gitDiffHighlighter.getAST("const value = 1", "secret.ts", "ts")).toBeUndefined()
  expect(gitDiffHighlighter.getAST("const value = 1", "bundle.min.js", "js")).toBeUndefined()
  expect(gitDiffHighlighter.getAST("const value = 1", "src/value.ts", "ts")).toBeTruthy()
})
