import { DiffFile } from "@git-diff-view/vue"
import type { GitFileDiff } from "@deskfleet/protocol/git"
import { fileCodeLanguage } from "../../services/code-highlight.ts"
import { gitDiffHighlighter } from "./git-diff-highlighter.ts"

export type GitDiffSource = Pick<GitFileDiff, "path" | "oldContent" | "newContent" | "patch">
export type GitDiffBundle = ReturnType<DiffFile["getBundle"]>

// DiffView consumes the prebuilt HTML templates. Sending the full Shiki
// syntax trees as well makes deserialization expensive even for tiny edits
// in files with a lot of unchanged context. Keep the token count for the
// renderer's long-line check without changing the worker's cached lines.
function compactSyntax(lines: GitDiffBundle["oldFileSyntaxLines"]): GitDiffBundle["oldFileSyntaxLines"] {
  if (!lines) return lines
  return Object.fromEntries(Object.entries(lines).map(([key, line]) => [
    key, line.template ? { ...line, nodeList: new Array(line.nodeList.length) } : line,
  ]))
}

export function buildGitDiffBundle(source: GitDiffSource): GitDiffBundle {
  const fileLang = fileCodeLanguage(source.path)
  const file = DiffFile.createInstance({
    oldFile: { fileName: source.path, fileLang, content: source.oldContent },
    newFile: { fileName: source.path, fileLang, content: source.newContent },
    hunks: [source.patch],
  })
  try {
    file.initRaw()
    file.buildSplitDiffLines()
    file.buildUnifiedDiffLines()
    file.initSyntax({ registerHighlighter: gitDiffHighlighter })
    const bundle = file.getBundle()
    bundle.oldFileSyntaxLines = compactSyntax(bundle.oldFileSyntaxLines)
    bundle.newFileSyntaxLines = compactSyntax(bundle.newFileSyntaxLines)
    return bundle
  } finally {
    file.clear()
  }
}
