import { adhdSkillName } from "@deskfleet/protocol/adhd-command"
import { useStorage } from "@vueuse/core"
import { defineStore } from "pinia"

export const PROMPT_SNIPPETS_STORAGE_KEY = "deskfleet.prompt-snippets"

/** A reusable prompt inserted by typing its `/command` in the composer. */
export interface PromptSnippet {
  id: string
  /** Shortcut name without the leading slash. */
  command: string
  description: string
  content: string
}

export interface PromptSnippetInput {
  command: string
  description?: string
  content: string
}

export type PromptSnippetIssue = "command" | "commandInvalid" | "commandReserved" | "commandDuplicate" | "content"

export function promptSnippetCommand(value: string): string {
  return value.trim().replace(/^\/+/u, "")
}

export function promptSnippetIssue(
  input: PromptSnippetInput,
  snippets: readonly Pick<PromptSnippet, "id" | "command">[],
  editing?: string,
): PromptSnippetIssue | undefined {
  const command = promptSnippetCommand(input.command)
  if (!command) return "command"
  if (/[\s/]/u.test(command)) return "commandInvalid"
  if (command.toLowerCase() === adhdSkillName) return "commandReserved"
  if (snippets.some(snippet => snippet.id !== editing && snippet.command.toLowerCase() === command.toLowerCase())) return "commandDuplicate"
  if (!input.content.trim()) return "content"
  return undefined
}

function readSnippets(raw: string): PromptSnippet[] {
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch { return [] }
  if (!Array.isArray(parsed)) return []
  const snippets: PromptSnippet[] = []
  const commands = new Set<string>()
  for (const value of parsed) {
    if (!value || typeof value !== "object") continue
    const { id, command, description, content } = value as Partial<Record<keyof PromptSnippet, unknown>>
    if (typeof id !== "string" || typeof command !== "string" || typeof content !== "string") continue
    const normalized = promptSnippetCommand(command)
    const key = normalized.toLowerCase()
    if (!normalized || /[\s/]/u.test(normalized) || !content.trim() || commands.has(key)) continue
    commands.add(key)
    snippets.push({ id, command: normalized, description: typeof description === "string" ? description : "", content })
  }
  return snippets
}

/** Registered prompt shortcuts belong to the viewing user and persist across sessions. */
export const usePromptSnippetsStore = defineStore("prompt-snippets", () => {
  const snippets = useStorage<PromptSnippet[]>(PROMPT_SNIPPETS_STORAGE_KEY, [], undefined, {
    writeDefaults: false,
    flush: "sync",
    serializer: { read: readSnippets, write: JSON.stringify },
  })

  function create(input: PromptSnippetInput): PromptSnippet {
    const snippet: PromptSnippet = {
      id: crypto.randomUUID(),
      command: promptSnippetCommand(input.command),
      description: input.description?.trim() ?? "",
      content: input.content,
    }
    snippets.value = [...snippets.value, snippet]
    return snippet
  }

  function update(id: string, input: PromptSnippetInput): void {
    snippets.value = snippets.value.map(snippet => snippet.id === id
      ? { ...snippet, command: promptSnippetCommand(input.command), description: input.description?.trim() ?? "", content: input.content }
      : snippet)
  }

  function remove(id: string): void {
    snippets.value = snippets.value.filter(snippet => snippet.id !== id)
  }

  return { snippets, create, update, remove }
})
