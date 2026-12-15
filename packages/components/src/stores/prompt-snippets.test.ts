import { createPinia, disposePinia, setActivePinia } from "pinia"
import { nextTick } from "vue"
import { afterEach, expect, test } from "vitest"
import {
  PROMPT_SNIPPETS_STORAGE_KEY,
  promptSnippetIssue,
  usePromptSnippetsStore,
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

test("prompt snippet commands reject blank, spaced, reserved, and duplicate names", () => {
  const snippets = [{ id: "one", command: "review" }]
  expect(promptSnippetIssue({ command: "  ", content: "Hi" }, snippets)).toBe("command")
  expect(promptSnippetIssue({ command: "two words", content: "Hi" }, snippets)).toBe("commandInvalid")
  expect(promptSnippetIssue({ command: "i-have-adhd", content: "Hi" }, snippets)).toBe("commandReserved")
  expect(promptSnippetIssue({ command: "/REVIEW", content: "Hi" }, snippets)).toBe("commandDuplicate")
  expect(promptSnippetIssue({ command: "review", content: "Hi" }, snippets, "one")).toBeUndefined()
  expect(promptSnippetIssue({ command: "review", content: " " }, [])).toBe("content")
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

test("stored snippets drop malformed, duplicate, and empty entries", () => {
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "a", command: "/Review", description: "First", content: "One" },
    { id: "b", command: "review", description: "Duplicate", content: "Two" },
    { id: "c", command: "with space", content: "Three" },
    { id: "d", command: "empty", content: "  " },
    { id: "e", command: "kept", content: "Four" },
  ]))
  const store = setup()
  expect(store.snippets).toEqual([
    { id: "a", command: "Review", description: "First", content: "One" },
    { id: "e", command: "kept", description: "", content: "Four" },
  ])
})
