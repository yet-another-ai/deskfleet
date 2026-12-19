import { adhdSkillName } from "@deskfleet/protocol/adhd-command"
import type { CentralApi, PromptSnippet, PromptSnippet as RemotePromptSnippet, PromptSnippetsSnapshot } from "@deskfleet/client/central"
import { defineStore } from "pinia"
import { computed, hasInjectionContext, onScopeDispose, ref, watch } from "vue"
import { useAccountSession } from "../composables/useAccountSession.ts"

export const PROMPT_SNIPPETS_STORAGE_KEY = "deskfleet.prompt-snippets"
const SCOPE_STORAGE_KEY = `${PROMPT_SNIPPETS_STORAGE_KEY}.scope`

/** A reusable prompt inserted by typing its `/command` in the composer. */
export type { PromptSnippet } from "@deskfleet/client/central"
export interface PromptSnippetInput {
  command: string
  description?: string
  content: string
}

export type PromptSnippetIssue = "command" | "commandInvalid" | "commandReserved" | "commandDuplicate" | "content"
export type PromptSnippetSyncState = "local" | "syncing" | "synced" | "error"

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

export function normalizePromptSnippets(values: readonly unknown[]): PromptSnippet[] {
  const snippets: PromptSnippet[] = []
  const commands = new Set<string>()
  for (const value of values) {
    if (!value || typeof value !== "object") continue
    const { id, command, description, content } = value as Partial<Record<keyof PromptSnippet, unknown>>
    if (typeof id !== "string" || typeof command !== "string" || typeof content !== "string") continue
    if (!id.trim() || id.length > 128) continue
    const normalized = promptSnippetCommand(command)
    const key = normalized.toLowerCase()
    if (!normalized || normalized.length > 48 || /[\s/]/u.test(normalized) || !content.trim() || content.length > 100_000 || commands.has(key)) continue
    const note = typeof description === "string" ? description.trim() : ""
    if (note.length > 160) continue
    commands.add(key)
    snippets.push({ id, command: normalized, description: note, content })
  }
  return snippets
}

function parseStoredSnippets(raw: string | null): PromptSnippet[] {
  if (raw === null) return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch { return [] }
  return Array.isArray(parsed) ? normalizePromptSnippets(parsed) : []
}

const scopeStorageKey = (scope: string) => `${PROMPT_SNIPPETS_STORAGE_KEY}:${scope}`

/** Registered prompt shortcuts belong to the viewing user and sync with the signed-in DeskFleet account. */
export const usePromptSnippetsStore = defineStore("prompt-snippets", () => {
  const injectedAccount = hasInjectionContext() ? useAccountSession() : undefined
  const account = injectedAccount?.ready && injectedAccount.account ? injectedAccount : undefined
  const snippets = ref<PromptSnippet[]>([])
  const syncState = ref<PromptSnippetSyncState>("local")
  const syncError = ref<string | undefined>()
  const loginScope = computed(() => {
    const value = account?.account.value
    return value?.user && value.serverUrl ? `${value.serverUrl}\u0000${value.user.id}` : undefined
  })

  let activeScope: string | undefined
  let context: { central: CentralApi; scope: string } | undefined
  let initialized = false
  let generation = 0
  let localChanges = 0
  let pullToken = 0
  let dirty = false
  let pushRunning = false
  let pushQueued = false
  let mergeLocalOnSync = false

  function persist(): void {
    const json = JSON.stringify(snippets.value)
    if (activeScope) {
      localStorage.setItem(scopeStorageKey(activeScope), json)
      localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, json)
      localStorage.setItem(SCOPE_STORAGE_KEY, activeScope)
    } else {
      localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, json)
      if (account) localStorage.setItem(SCOPE_STORAGE_KEY, "local")
    }
  }

  function applyLocal(values: PromptSnippet[]): void {
    snippets.value = values
  }

  async function pull(): Promise<void> {
    const current = context
    if (!current) return
    const token = ++pullToken
    const currentGeneration = generation
    const changesBefore = localChanges
    syncState.value = "syncing"
    syncError.value = undefined
    let snapshot: PromptSnippetsSnapshot
    try {
      snapshot = await current.central.promptSnippets()
    } catch (error) {
      if (token !== pullToken || current !== context || currentGeneration !== generation) return
      syncState.value = "error"
      syncError.value = error instanceof Error ? error.message : String(error)
      return
    }
    if (token !== pullToken || current !== context || currentGeneration !== generation) return
    if (localChanges !== changesBefore) return
    const remote = normalizePromptSnippets(snapshot.snippets)
    const mergeLocal = mergeLocalOnSync
    mergeLocalOnSync = false
    if (snapshot.revision === 0 && snippets.value.length > 0) {
      // First cloud save owns existing device-local snippets.
      dirty = true
      await push()
      return
    }
    if (mergeLocal && remote.length > 0 && snippets.value.length > 0) {
      const remoteIds = new Set(remote.map(snippet => snippet.id))
      const commands = new Set(remote.map(snippet => snippet.command.toLowerCase()))
      const extras = snippets.value.filter(snippet =>
        !remoteIds.has(snippet.id) && !commands.has(snippet.command.toLowerCase()))
      if (extras.length > 0) {
        applyLocal([...remote, ...extras])
        persist()
        dirty = true
        await push()
        return
      }
    }
    applyLocal(remote)
    persist()
    dirty = false
    syncState.value = "synced"
    syncError.value = undefined
  }

  async function push(): Promise<void> {
    const current = context
    if (!current) return
    if (pushRunning) {
      pushQueued = true
      return
    }
    pushRunning = true
    const currentGeneration = generation
    try {
      while (current === context && currentGeneration === generation) {
        pushQueued = false
        const payload: RemotePromptSnippet[] = snippets.value.map(snippet => ({ ...snippet }))
        const serialized = JSON.stringify(payload)
        try {
          await current.central.updatePromptSnippets(payload)
        } catch (error) {
          if (current === context && currentGeneration === generation) {
            syncState.value = "error"
            syncError.value = error instanceof Error ? error.message : String(error)
          }
          return
        }
        if (current !== context || currentGeneration !== generation) return
        dirty = false
        if (JSON.stringify(snippets.value) === serialized) {
          syncState.value = "synced"
          syncError.value = undefined
          break
        }
      }
    } finally {
      pushRunning = false
      if (pushQueued) {
        pushQueued = false
        void push()
      }
    }
  }

  function connect(scope: string): void {
    if (!account) return
    generation++
    pullToken++
    activeScope = scope
    context = { central: account.central, scope }
    dirty = false
    pushQueued = false
    const scopedRaw = localStorage.getItem(scopeStorageKey(scope))
    let cached: PromptSnippet[]
    if (scopedRaw !== null) cached = parseStoredSnippets(scopedRaw)
    else {
      const marker = localStorage.getItem(SCOPE_STORAGE_KEY)
      cached = marker === null || marker === "local" ? parseStoredSnippets(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)) : []
    }
    mergeLocalOnSync = scopedRaw === null && cached.length > 0
    applyLocal(cached)
    persist()
    syncState.value = "syncing"
    syncError.value = undefined
    void pull()
  }

  function switchLocal(): void {
    generation++
    pullToken++
    activeScope = undefined
    context = undefined
    dirty = false
    pushQueued = false
    mergeLocalOnSync = false
    const marker = localStorage.getItem(SCOPE_STORAGE_KEY)
    const scoped = marker === null || marker === "local"
    applyLocal(scoped ? parseStoredSnippets(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)) : [])
    if (!scoped) {
      localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, "[]")
      localStorage.setItem(SCOPE_STORAGE_KEY, "local")
    }
    syncState.value = "local"
    syncError.value = undefined
  }

  function commit(next: PromptSnippet[]): void {
    snippets.value = next
    localChanges++
    persist()
    if (!activeScope || !context) return
    dirty = true
    syncState.value = "syncing"
    syncError.value = undefined
    void push()
  }

  function create(input: PromptSnippetInput): PromptSnippet {
    const snippet: PromptSnippet = {
      id: crypto.randomUUID(),
      command: promptSnippetCommand(input.command),
      description: input.description?.trim() ?? "",
      content: input.content,
    }
    commit([...snippets.value, snippet])
    return snippet
  }

  function update(id: string, input: PromptSnippetInput): void {
    commit(snippets.value.map(snippet => snippet.id === id
      ? { ...snippet, command: promptSnippetCommand(input.command), description: input.description?.trim() ?? "", content: input.content }
      : snippet))
  }

  function remove(id: string): void {
    commit(snippets.value.filter(snippet => snippet.id !== id))
  }

  function retrySync(): void {
    if (!context) return
    syncState.value = "syncing"
    syncError.value = undefined
    if (dirty) void push()
    else void pull()
  }

  if (!account) {
    initialized = true
    applyLocal(parseStoredSnippets(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)))
  } else {
    watch([() => account.ready.value, loginScope], ([ready, scope]) => {
      if (!ready) return
      if (scope) {
        if (scope !== activeScope || !context) connect(scope)
        initialized = true
      } else {
        if (!initialized || activeScope !== undefined) switchLocal()
        initialized = true
      }
    }, { immediate: true, flush: "sync" })
  }

  const unsubscribe = account?.central.onEvent(event => {
    if (!account?.ready.value || event.type !== "connection" || !event.connected || !context) return
    if (dirty) void push()
    else void pull()
  })

  const onStorage = typeof window === "undefined" ? undefined : (event: StorageEvent) => {
    const key = activeScope ? scopeStorageKey(activeScope) : PROMPT_SNIPPETS_STORAGE_KEY
    if (event.key !== key || event.newValue === null) return
    const next = parseStoredSnippets(event.newValue)
    if (JSON.stringify(next) === JSON.stringify(snippets.value)) return
    snippets.value = next
    if (activeScope && context) {
      dirty = true
      syncState.value = "syncing"
      void push()
    }
  }
  if (onStorage) window.addEventListener("storage", onStorage)
  onScopeDispose(() => {
    generation++
    pullToken++
    context = undefined
    unsubscribe?.()
    if (onStorage) window.removeEventListener("storage", onStorage)
  })

  return { snippets, create, update, remove, syncState, syncError, retrySync }
})
