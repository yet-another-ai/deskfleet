import { adhdSkillName } from "@deskfleet/protocol/adhd-command"
import type { PromptSnippet } from "@deskfleet/client/central"

export const PROMPT_SNIPPETS_STORAGE_KEY = "deskfleet.prompt-snippets"
export const LEGACY_SCOPE_STORAGE_KEY = `${PROMPT_SNIPPETS_STORAGE_KEY}.scope`
export const MAX_PROMPT_SNIPPETS = 500
export const MAX_PROMPT_COMMAND_CHARS = 48
export const MAX_PROMPT_DESCRIPTION_CHARS = 160
export const MAX_PROMPT_CONTENT_BYTES = 100_000
export const MAX_PROMPT_ID_BYTES = 128

const utf8Encoder = new TextEncoder()

export interface PromptSnippetInput {
  command: string
  description?: string
  content: string
}

export type PromptSnippetIssue =
  | "limit" | "command" | "commandTooLong" | "commandInvalid" | "commandReserved"
  | "commandDuplicate" | "descriptionTooLong" | "content" | "contentTooLong"

export type PromptSnippetSyncState = "local" | "syncing" | "synced" | "conflict" | "error"

export interface PromptSnippetConflict {
  id: string
  local: PromptSnippet | null
  remote: PromptSnippet | null
}

export interface StoredScopedSnippets {
  version: 1
  revision: number | null
  dirty: boolean
  snippets: PromptSnippet[]
  cloudSnippets?: PromptSnippet[]
  base: Record<string, string>
  conflicts?: PromptSnippetConflict[]
  error?: string
}

export const utf8ByteLength = (value: string): number => utf8Encoder.encode(value).byteLength
export const promptSnippetCommand = (value: string): string => value.trim().replace(/^\/+/u, "")
export const scopeStorageKey = (scope: string): string => `${PROMPT_SNIPPETS_STORAGE_KEY}:${scope}`

/** Compact deterministic fingerprint so `base` never duplicates 100 KB prompt bodies in `localStorage`. */
export function snippetFingerprint(snippet: Pick<PromptSnippet, "command" | "description" | "content">): string {
  const raw = `${promptSnippetCommand(snippet.command)}\u0000${snippet.description.trim()}\u0000${snippet.content}`
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 0x01000193)
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b)
  }
  return `${raw.length.toString(36)}-${((h1 ^ (h1 >>> 16)) >>> 0).toString(36)}-${((h2 ^ (h2 >>> 13)) >>> 0).toString(36)}`
}

export function promptSnippetIssue(
  input: PromptSnippetInput,
  snippets: readonly Pick<PromptSnippet, "id" | "command">[],
  editing?: string,
): PromptSnippetIssue | undefined {
  const command = promptSnippetCommand(input.command)
  if (!command) return "command"
  if (/[\s/]/u.test(command)) return "commandInvalid"
  if ([...command].length > MAX_PROMPT_COMMAND_CHARS) return "commandTooLong"
  if (command.toLowerCase() === adhdSkillName) return "commandReserved"
  if (snippets.some(s => s.id !== editing && s.command.toLowerCase() === command.toLowerCase())) return "commandDuplicate"
  const count = new Set(snippets.filter(s => s.id !== editing).map(s => s.id)).size
  if (count >= MAX_PROMPT_SNIPPETS) return "limit"
  if ([...(input.description?.trim() ?? "")].length > MAX_PROMPT_DESCRIPTION_CHARS) return "descriptionTooLong"
  if (!input.content.trim()) return "content"
  if (utf8ByteLength(input.content) > MAX_PROMPT_CONTENT_BYTES) return "contentTooLong"
  return undefined
}

export function fitsCloudLimits(snippet: PromptSnippet): boolean {
  return utf8ByteLength(snippet.id) <= MAX_PROMPT_ID_BYTES
    && [...snippet.command].length <= MAX_PROMPT_COMMAND_CHARS
    && snippet.command.toLowerCase() !== adhdSkillName
    && [...snippet.description].length <= MAX_PROMPT_DESCRIPTION_CHARS
    && utf8ByteLength(snippet.content) <= MAX_PROMPT_CONTENT_BYTES
}

export const isCloudValidPayload = (snippets: readonly PromptSnippet[]): boolean =>
  snippets.length <= MAX_PROMPT_SNIPPETS && snippets.every(fitsCloudLimits)

export function normalizePromptSnippets(values: readonly unknown[], strictCloud = true): PromptSnippet[] {
  const snippets: PromptSnippet[] = []
  const ids = new Set<string>()
  const commands = new Set<string>()
  for (const value of values) {
    if (!value || typeof value !== "object") continue
    const { id, command, description, content } = value as Partial<Record<keyof PromptSnippet, unknown>>
    if (typeof id !== "string" || typeof command !== "string" || typeof content !== "string") continue
    if (!id.trim() || ids.has(id)) continue
    const normalized = promptSnippetCommand(command)
    const key = normalized.toLowerCase()
    if (!normalized || /[\s/]/u.test(normalized) || !content.trim() || commands.has(key)) continue
    const candidate: PromptSnippet = { id, command: normalized, description: typeof description === "string" ? description.trim() : "", content }
    if (strictCloud && (!fitsCloudLimits(candidate) || snippets.length >= MAX_PROMPT_SNIPPETS)) continue
    ids.add(id)
    commands.add(key)
    snippets.push(candidate)
  }
  return snippets
}

export const buildBaseMap = (values: readonly PromptSnippet[]): Record<string, string> =>
  Object.fromEntries(values.map(snippet => [snippet.id, snippetFingerprint(snippet)]))

export const sameSnippets = (left: readonly PromptSnippet[], right: readonly PromptSnippet[]): boolean =>
  left.length === right.length && left.every((a, i) => {
    const b = right[i]!
    return a.id === b.id && a.command === b.command && a.description === b.description && a.content === b.content
  })

export const matchesBase = (values: readonly PromptSnippet[], base: Readonly<Record<string, string>>): boolean =>
  values.length === Object.keys(base).length && values.every(s => base[s.id] === snippetFingerprint(s))

export function replaceOrRemoveSnippet(
  list: PromptSnippet[],
  replacement: PromptSnippet | null,
  matchIds: readonly (string | undefined)[],
): PromptSnippet[] {
  const idSet = new Set(matchIds.filter((id): id is string => !!id))
  if (replacement === null) return list.filter(item => !idSet.has(item.id))
  const key = replacement.command.toLowerCase()
  const matches = (item: PromptSnippet) => idSet.has(item.id) || item.command.toLowerCase() === key
  const replaceIdx = list.findIndex(matches)
  const next = list.filter((item, idx) => idx === replaceIdx || !matches(item))
  if (replaceIdx >= 0 && replaceIdx < next.length) next[replaceIdx] = replacement
  else next.push(replacement)
  return next
}

/** Overlays unresolved `local` conflict candidates onto `cloudSnippets` to derive the local UI view. */
export const applyLocalConflicts = (cloud: readonly PromptSnippet[], conflicts: readonly PromptSnippetConflict[]): PromptSnippet[] =>
  conflicts.reduce((acc, c) => replaceOrRemoveSnippet(acc, c.local, [c.id, c.local?.id, c.remote?.id]), [...cloud])

export function parseLocalSnippets(raw: string | null): PromptSnippet[] {
  if (raw === null) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? normalizePromptSnippets(parsed, false) : []
  } catch { return [] }
}

export function parseScopedStorage(raw: string | null): {
  revision: number | null
  dirty: boolean
  cloudSnippets: PromptSnippet[]
  base: Record<string, string>
  conflicts: PromptSnippetConflict[]
  error?: string
} {
  const empty = { revision: null, dirty: false, cloudSnippets: [] as PromptSnippet[], base: {} as Record<string, string>, conflicts: [] as PromptSnippetConflict[] }
  if (raw === null) return empty
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch { return empty }
  if (Array.isArray(parsed)) {
    const cloudSnippets = normalizePromptSnippets(parsed, false)
    return { revision: null, dirty: false, cloudSnippets, base: buildBaseMap(cloudSnippets), conflicts: [] }
  }
  if (!parsed || typeof parsed !== "object") return empty
  const record = parsed as Partial<StoredScopedSnippets>
  const fallbackSnippets = Array.isArray(record.snippets) ? normalizePromptSnippets(record.snippets, false) : []
  const cloudSnippets = Array.isArray(record.cloudSnippets) ? normalizePromptSnippets(record.cloudSnippets, false) : fallbackSnippets
  const revision = typeof record.revision === "number" && Number.isSafeInteger(record.revision) && record.revision >= 0 ? record.revision : null
  const base: Record<string, string> = {}
  if (record.base && typeof record.base === "object" && !Array.isArray(record.base)) {
    for (const [id, fp] of Object.entries(record.base)) if (typeof fp === "string") base[id] = fp
  }
  const conflicts: PromptSnippetConflict[] = []
  if (Array.isArray(record.conflicts)) {
    for (const entry of record.conflicts) {
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id.trim()) continue
      const local = entry.local ? normalizePromptSnippets([entry.local], false)[0] ?? null : null
      const remote = entry.remote ? normalizePromptSnippets([entry.remote])[0] ?? null : null
      if (local || remote) conflicts.push({ id: entry.id, local, remote })
    }
  }
  const error = typeof record.error === "string" && record.error ? record.error : undefined
  return { revision, dirty: record.dirty === true, cloudSnippets, base, conflicts, ...(error ? { error } : {}) }
}

/**
 * 3-way rebase of non-conflicting local snippets against a remote snapshot.
 * Disjoint edits merge into `mergedCloud`; conflicting items (including chained
 * local `/command` renames colliding with remote commands) revert to their remote
 * state in `mergedCloud` and surface in `conflicts`.
 */
export function rebaseThreeWay(
  base: Readonly<Record<string, string>>,
  local: readonly PromptSnippet[],
  remote: readonly PromptSnippet[],
): { mergedCloud: PromptSnippet[]; conflicts: PromptSnippetConflict[] } {
  const localById = new Map(local.map(item => [item.id, item]))
  const remoteById = new Map(remote.map(item => [item.id, item]))
  const orderedIds = new Set([...remote.map(item => item.id), ...local.map(item => item.id), ...Object.keys(base)])
  type Candidate = { item: PromptSnippet; source: "local" | "remote" | "shared" }
  const survivors: Candidate[] = []
  const conflicts: PromptSnippetConflict[] = []

  for (const id of orderedIds) {
    const bFp = base[id]
    const lItem = localById.get(id)
    const rItem = remoteById.get(id)
    const lFp = lItem ? snippetFingerprint(lItem) : undefined
    const rFp = rItem ? snippetFingerprint(rItem) : undefined
    if (lItem && rItem) {
      if (lFp === rFp) survivors.push({ item: rItem, source: "shared" })
      else if (lFp === bFp) survivors.push({ item: rItem, source: "remote" })
      else if (rFp === bFp) survivors.push({ item: lItem, source: "local" })
      else {
        survivors.push({ item: rItem, source: "remote" })
        conflicts.push({ id, local: lItem, remote: rItem })
      }
    } else if (lItem) {
      if (bFp === undefined) survivors.push({ item: lItem, source: "local" })
      else if (lFp !== bFp) conflicts.push({ id, local: lItem, remote: null })
    } else if (rItem) {
      if (bFp === undefined) survivors.push({ item: rItem, source: "remote" })
      else if (rFp !== bFp) {
        survivors.push({ item: rItem, source: "remote" })
        conflicts.push({ id, local: null, remote: rItem })
      }
    }
  }

  let changed = true
  while (changed) {
    changed = false
    const byCommand = new Map<string, number>()
    for (let i = 0; i < survivors.length; i++) {
      const current = survivors[i]!
      const key = current.item.command.toLowerCase()
      const prevIdx = byCommand.get(key)
      if (prevIdx === undefined) {
        byCommand.set(key, i)
        continue
      }
      const prev = survivors[prevIdx]!
      const localIdx = current.source === "local" ? i : prevIdx
      const localItem = survivors[localIdx]!.item
      const remoteItem = (localIdx === i ? prev : current).item
      const origRemote = remoteById.get(localItem.id)
      if (origRemote) {
        survivors[localIdx] = { item: origRemote, source: "remote" }
        if (!conflicts.some(c => c.id === localItem.id)) {
          conflicts.push({ id: localItem.id, local: localItem, remote: origRemote })
        }
      } else if (snippetFingerprint(localItem) === snippetFingerprint(remoteItem)) {
        survivors.splice(localIdx, 1)
      } else {
        survivors.splice(localIdx, 1)
        const delIdx = conflicts.findIndex(c => c.local === null && c.remote?.id === remoteItem.id)
        if (delIdx >= 0) conflicts[delIdx] = { id: localItem.id, local: localItem, remote: remoteItem }
        else if (!conflicts.some(c => c.id === localItem.id)) {
          const remoteClaimed = conflicts.some(c => c.remote?.id === remoteItem.id)
          conflicts.push({ id: localItem.id, local: localItem, remote: remoteClaimed ? null : remoteItem })
        }
      }
      changed = true
      break
    }
  }

  return { mergedCloud: survivors.map(entry => entry.item), conflicts }
}
