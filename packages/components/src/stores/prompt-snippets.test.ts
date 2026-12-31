import { createPinia, disposePinia, setActivePinia } from "pinia"
import { nextTick } from "vue"
import { afterEach, expect, test } from "vitest"
import {
  MAX_PROMPT_COMMAND_CHARS,
  MAX_PROMPT_DESCRIPTION_CHARS,
  MAX_PROMPT_SNIPPETS,
  PROMPT_SNIPPETS_STORAGE_KEY,
  applyLocalConflicts,
  buildBaseMap,
  matchesBase,
  promptSnippetIssue,
  rebaseThreeWay,
  usePromptSnippetsStore,
  type PromptSnippet,
} from "./prompt-snippets.ts"

let pinia: ReturnType<typeof createPinia> | undefined
afterEach(() => {
  if (pinia) disposePinia(pinia)
  pinia = undefined
  localStorage.removeItem(PROMPT_SNIPPETS_STORAGE_KEY)
})

function setup() {
  pinia = createPinia()
  setActivePinia(pinia)
  return usePromptSnippetsStore()
}

test("prompt snippet commands reject blank, spaced, reserved, duplicate, and over-limit inputs using Unicode scalars and UTF-8 bytes", () => {
  const snippets = [{ id: "one", command: "review" }]
  expect(promptSnippetIssue({ command: "  ", content: "Hi" }, snippets)).toBe("command")
  expect(promptSnippetIssue({ command: "two words", content: "Hi" }, snippets)).toBe("commandInvalid")
  expect(promptSnippetIssue({ command: "i-have-adhd", content: "Hi" }, snippets)).toBe("commandReserved")
  expect(promptSnippetIssue({ command: "/REVIEW", content: "Hi" }, snippets)).toBe("commandDuplicate")
  expect(promptSnippetIssue({ command: "review", content: "Hi" }, snippets, "one")).toBeUndefined()
  expect(promptSnippetIssue({ command: "review", content: " " }, [])).toBe("content")

  expect(promptSnippetIssue({ command: `/${"a".repeat(MAX_PROMPT_COMMAND_CHARS)}`, content: "Hi" }, [])).toBeUndefined()
  expect(promptSnippetIssue({ command: "a".repeat(MAX_PROMPT_COMMAND_CHARS + 1), content: "Hi" }, [])).toBe("commandTooLong")

  expect(promptSnippetIssue({ command: "emoji", description: "🚀".repeat(81), content: "Hi" }, [])).toBeUndefined()
  expect(promptSnippetIssue({ command: "desc", description: "a".repeat(MAX_PROMPT_DESCRIPTION_CHARS + 1), content: "Hi" }, [])).toBe("descriptionTooLong")

  expect(promptSnippetIssue({ command: "cjk-ok", content: "测".repeat(33_333) }, [])).toBeUndefined()
  expect(promptSnippetIssue({ command: "cjk-over", content: "测".repeat(33_334) }, [])).toBe("contentTooLong")

  const full = Array.from({ length: MAX_PROMPT_SNIPPETS }, (_, i) => ({ id: `id-${i}`, command: `cmd-${i}` }))
  expect(promptSnippetIssue({ command: "overflow", content: "Hi" }, full)).toBe("limit")
  expect(promptSnippetIssue({ command: "cmd-0", content: "Updated" }, full, "id-0")).toBeUndefined()
})

test("creating, updating, and removing snippets persists them for the user", async () => {
  const store = setup()
  const created = store.create({ command: "/review", description: " Review a diff ", content: "Review this diff carefully." })
  await nextTick()
  expect(created.command).toBe("review")
  expect(created.description).toBe("Review a diff")
  expect(JSON.parse(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)!)).toEqual([created])

  store.update(created.id, { command: "audit", content: "Audit the change." })
  await nextTick()
  expect(store.snippets).toEqual([{ ...created, command: "audit", description: "", content: "Audit the change." }])
  expect(JSON.parse(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)!)).toEqual(store.snippets)

  store.remove(created.id)
  await nextTick()
  expect(store.snippets).toEqual([])
  expect(JSON.parse(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)!)).toEqual([])
})

test("stored snippets drop malformed, duplicate, and empty entries while preserving pre-existing oversized user text across reload", () => {
  const overlongDesc = "a".repeat(165)
  const overlongCjk = "测".repeat(40_000)
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "a", command: "/Review", description: "First", content: "One" },
    { id: "b", command: "review", description: "Duplicate", content: "Two" },
    { id: "c", command: "with space", content: "Three" },
    { id: "d", command: "empty", content: "  " },
    { id: "e", command: "kept", content: "Four" },
    { id: "f", command: "legacy-desc", description: overlongDesc, content: "Kept locally" },
    { id: "g", content: overlongCjk, command: "legacy-cjk", description: "" },
  ]))
  const store = setup()
  expect(store.snippets).toEqual([
    { id: "a", command: "Review", description: "First", content: "One" },
    { id: "e", command: "kept", description: "", content: "Four" },
    { id: "f", command: "legacy-desc", description: overlongDesc, content: "Kept locally" },
    { id: "g", command: "legacy-cjk", description: "", content: overlongCjk },
  ])
})

test("rebaseThreeWay keeps remote copies in mergedCloud for conflicted items, including single and chained local renames onto remote commands", () => {
  const baseItems: PromptSnippet[] = [
    { id: "edit-both", command: "summary", description: "", content: "v1" },
    { id: "del-remote", command: "notes", description: "", content: "v1" },
    { id: "del-local", command: "standup", description: "", content: "v1" },
    { id: "clean-edit", command: "release", description: "", content: "v1" },
  ]
  const base = buildBaseMap(baseItems)
  const local: PromptSnippet[] = [
    { id: "edit-both", command: "summary", description: "", content: "local v2" },
    { id: "del-remote", command: "notes", description: "", content: "local v2" },
    { id: "clean-edit", command: "release", description: "", content: "local release v2" },
    { id: "loc-ship", command: "ship", description: "", content: "local ship" },
  ]
  const remote: PromptSnippet[] = [
    { id: "edit-both", command: "summary", description: "", content: "remote v2" },
    { id: "del-local", command: "standup", description: "", content: "remote v2" },
    { id: "clean-edit", command: "release", description: "", content: "v1" },
    { id: "rem-ship", command: "SHIP", description: "", content: "remote ship" },
  ]

  const { mergedCloud, conflicts } = rebaseThreeWay(base, local, remote)
  expect(conflicts.map(c => c.id)).toEqual(["edit-both", "del-local", "del-remote", "loc-ship"])
  expect(mergedCloud).toEqual([
    { id: "edit-both", command: "summary", description: "", content: "remote v2" },
    { id: "del-local", command: "standup", description: "", content: "remote v2" },
    { id: "clean-edit", command: "release", description: "", content: "local release v2" },
    { id: "rem-ship", command: "SHIP", description: "", content: "remote ship" },
  ])
  expect(applyLocalConflicts(mergedCloud, conflicts).map(s => [s.id, s.content])).toEqual([
    ["edit-both", "local v2"],
    ["clean-edit", "local release v2"],
    ["loc-ship", "local ship"],
    ["del-remote", "local v2"],
  ])

  // Offline rename of `id-1` (`/review` -> `/audit`) plus new `id-2` (`/review`) against remote edit of `id-1` (`/review`) keeps both local snippets!
  const renameBase = buildBaseMap([{ id: "id-1", command: "review", description: "", content: "v1" }])
  const renameRebase = rebaseThreeWay(
    renameBase,
    [
      { id: "id-1", command: "audit", description: "", content: "local renamed audit" },
      { id: "id-2", command: "review", description: "", content: "new local review" },
    ],
    [{ id: "id-1", command: "review", description: "", content: "remote review v2" }],
  )
  expect(renameRebase.mergedCloud).toEqual([{ id: "id-1", command: "review", description: "", content: "remote review v2" }])
  expect(renameRebase.conflicts.map(c => c.id)).toEqual(["id-1", "id-2"])
  expect(applyLocalConflicts(renameRebase.mergedCloud, renameRebase.conflicts)).toEqual([
    { id: "id-1", command: "audit", description: "", content: "local renamed audit" },
    { id: "id-2", command: "review", description: "", content: "new local review" },
  ])

  // Chained local rename (`s0: /zero -> /alpha`, `s1: /alpha -> /beta`) where `s0` & `s1` are unchanged on remote (`rFp === bFp`)
  // and remote adds `s2: /beta`: fixed-point reversion preserves all 3 remote items in `mergedCloud` with zero synthetic `"Removed"` conflicts!
  const chainBaseItems: PromptSnippet[] = [
    { id: "s0", command: "zero", description: "", content: "v1" },
    { id: "s1", command: "alpha", description: "", content: "v1" },
  ]
  const chainRemote: PromptSnippet[] = [
    ...chainBaseItems,
    { id: "s2", command: "beta", description: "", content: "remote beta" },
  ]
  const chainRebase = rebaseThreeWay(
    buildBaseMap(chainBaseItems),
    [
      { id: "s0", command: "alpha", description: "", content: "v1" },
      { id: "s1", command: "beta", description: "", content: "v1" },
    ],
    chainRemote,
  )
  expect(chainRebase.mergedCloud).toEqual(chainRemote)
  expect(matchesBase(chainRebase.mergedCloud, buildBaseMap(chainRemote))).toBe(true)
  expect(chainRebase.conflicts.map(c => [c.id, c.local?.command, c.remote?.command])).toEqual([
    ["s1", "beta", "alpha"],
    ["s0", "alpha", "zero"],
  ])
  expect(applyLocalConflicts(chainRebase.mergedCloud, chainRebase.conflicts).map(s => [s.id, s.command])).toEqual([
    ["s0", "alpha"],
    ["s1", "beta"],
  ])
})
