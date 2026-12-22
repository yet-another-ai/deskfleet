import { processAST } from "@git-diff-view/lowlight"
import type { DiffAST, DiffHighlighter } from "@git-diff-view/vue"
import { canHighlight, fileCodeLanguage, highlighter } from "../../services/code-highlight.ts"

const ignoreSyntaxHighlightList: (string | RegExp)[] = []
let maxLineToIgnoreSyntax = 2000

function resolveLanguage(lang?: string, fileName?: string): string | undefined {
  for (const candidate of [
    lang && canHighlight(lang) ? lang : undefined,
    lang ? fileCodeLanguage(`file.${lang}`) : undefined,
    fileName ? fileCodeLanguage(fileName) : undefined,
  ]) {
    if (candidate && canHighlight(candidate)) return candidate
  }
  return undefined
}

/** DiffView adapter backed by the app's existing Shiki highlighter instead of lowlight. */
export const gitDiffHighlighter: Omit<DiffHighlighter, "getHighlighterEngine"> = {
  name: "shiki",
  type: "class",
  get maxLineToIgnoreSyntax() { return maxLineToIgnoreSyntax },
  set maxLineToIgnoreSyntax(value: number) { maxLineToIgnoreSyntax = value },
  get ignoreSyntaxHighlightList() { return ignoreSyntaxHighlightList },
  set ignoreSyntaxHighlightList(value: (string | RegExp)[]) { ignoreSyntaxHighlightList.splice(0, ignoreSyntaxHighlightList.length, ...value) },
  setMaxLineToIgnoreSyntax(value: number) { maxLineToIgnoreSyntax = value },
  setIgnoreSyntaxHighlightList(value: (string | RegExp)[]) { ignoreSyntaxHighlightList.splice(0, ignoreSyntaxHighlightList.length, ...value) },
  getAST(raw, fileName, lang) {
    if (raw.split("\n").length > maxLineToIgnoreSyntax) return undefined as unknown as DiffAST
    if (fileName && ignoreSyntaxHighlightList.some(item => item instanceof RegExp ? item.test(fileName) : item === fileName)) {
      return undefined as unknown as DiffAST
    }
    const language = resolveLanguage(lang, fileName)
    if (!language) return undefined as unknown as DiffAST
    try {
      return highlighter.codeToHast(raw, {
        lang: language,
        themes: { dark: "github-dark", light: "github-light" },
        cssVariablePrefix: "--diff-view-",
        defaultColor: false,
        mergeWhitespaces: false,
      }) as DiffAST
    } catch {
      return undefined as unknown as DiffAST
    }
  },
  processAST(ast) {
    return processAST(ast as Parameters<typeof processAST>[0])
  },
  hasRegisteredCurrentLang(lang) {
    return resolveLanguage(lang) !== undefined
  },
}
