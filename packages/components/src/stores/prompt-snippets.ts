import type { CentralApi, PromptSnippet, PromptSnippet as RemotePromptSnippet, PromptSnippetsSnapshot } from "@deskfleet/client/central"
import { CentralRequestError } from "@deskfleet/client/request-diagnostics"
import { useEventListener } from "@vueuse/core"
import { defineStore, type Pinia } from "pinia"
import { computed, hasInjectionContext, inject, onScopeDispose, ref, shallowRef, watch, type InjectionKey } from "vue"
import { useAccountSession, type AccountSession } from "../composables/useAccountSession.ts"
import {
  LEGACY_SCOPE_STORAGE_KEY, PROMPT_SNIPPETS_STORAGE_KEY,
  applyLocalConflicts, buildBaseMap, isCloudValidPayload, matchesBase, normalizePromptSnippets,
  parseLocalSnippets, parseScopedStorage, promptSnippetCommand,
  rebaseThreeWay, replaceOrRemoveSnippet, sameSnippets, scopeStorageKey, snippetFingerprint,
  type PromptSnippetConflict, type PromptSnippetInput, type PromptSnippetSyncState, type StoredScopedSnippets,
} from "./prompt-snippets-model.ts"

export type { PromptSnippet, PromptSnippetsSnapshot } from "@deskfleet/client/central"
export * from "./prompt-snippets-model.ts"

const MAX_CONFLICT_RETRIES = 3
const CLOUD_LIMIT_ERROR = "Prompt snippets exceed account sync limits."

function safeGetItem(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}
function safeSetItem(key: string, value: string): void {
  try { localStorage.setItem(key, value) } catch { /* Keep in-memory state working when storage is restricted. */ }
}
function safeRemoveItem(key: string): void {
  try { localStorage.removeItem(key) } catch { /* Ignore restricted storage errors. */ }
}
function purgeLegacyAccountMirror(): boolean {
  const marker = safeGetItem(LEGACY_SCOPE_STORAGE_KEY)
  if (marker !== null && marker !== "local") {
    safeRemoveItem(PROMPT_SNIPPETS_STORAGE_KEY)
    safeRemoveItem(LEGACY_SCOPE_STORAGE_KEY)
    return false
  }
  if (marker === "local") safeRemoveItem(LEGACY_SCOPE_STORAGE_KEY)
  return true
}
const isConflictError = (error: unknown): boolean =>
  error instanceof CentralRequestError && error.diagnostics.status === 409

const definePromptSnippetsStore = defineStore("prompt-snippets", () => {
  const accountRef = shallowRef<AccountSession>()
  const cloudSnippets = ref<PromptSnippet[]>([])
  const conflicts = ref<PromptSnippetConflict[]>([])
  const snippets = computed<PromptSnippet[]>({
    get: () => applyLocalConflicts(cloudSnippets.value, conflicts.value),
    set: next => { cloudSnippets.value = [...next] },
  })
  const syncState = ref<PromptSnippetSyncState>("local")
  const syncError = ref<string | undefined>()
  const loginScope = computed(() => {
    const value = accountRef.value?.account.value
    return value?.user && value.serverUrl ? `${value.serverUrl}\u0000${value.user.id}` : undefined
  })

  let activeScope: string | undefined
  let context: { central: CentralApi; scope: string } | undefined
  let initialized = true, disposed = false, pullPending = false, dirty = false
  let migratingLocal = false, pushRunning = false, pushQueued = false
  let generation = 0, pullToken = 0
  let revision: number | null = null
  let base: Record<string, string> = {}
  purgeLegacyAccountMirror()
  let lastObservedStorageJson: string | null = safeGetItem(PROMPT_SNIPPETS_STORAGE_KEY)
  let unsubscribeCentral: (() => void) | undefined

  cloudSnippets.value = parseLocalSnippets(lastObservedStorageJson)

  const idleSyncState = (): PromptSnippetSyncState => (conflicts.value.length > 0 ? "conflict" : "synced")

  function resetScope(scope?: string, central?: CentralApi): void {
    generation++; pullToken++; pullPending = false; pushQueued = false
    activeScope = scope
    context = scope && central ? { central, scope } : undefined
  }

  function failSync(reason: unknown, save = true): void {
    syncState.value = "error"
    syncError.value = reason instanceof Error ? reason.message : String(reason)
    if (save) persist()
  }

  function applyScopedStorage(raw: string, fromPeer: boolean): boolean {
    if (fromPeer && pushRunning) return false
    const stored = parseScopedStorage(raw)
    if (fromPeer && revision !== null && (stored.revision === null || stored.revision < revision)) return false
    lastObservedStorageJson = raw
    revision = stored.revision; base = stored.base; dirty = stored.dirty
    conflicts.value = stored.conflicts
    syncError.value = fromPeer ? stored.error : undefined
    if (!sameSnippets(stored.cloudSnippets, cloudSnippets.value)) cloudSnippets.value = stored.cloudSnippets
    if (fromPeer && !stored.dirty && stored.revision !== null) { pullToken++; pullPending = false }
    return true
  }

  function persist(): void {
    if (activeScope) safeRemoveItem(PROMPT_SNIPPETS_STORAGE_KEY)
    const key = activeScope ? scopeStorageKey(activeScope) : PROMPT_SNIPPETS_STORAGE_KEY
    const payload: StoredScopedSnippets | PromptSnippet[] = activeScope
      ? {
          version: 1, revision, dirty, snippets: snippets.value, base,
          ...(conflicts.value.length ? { cloudSnippets: cloudSnippets.value, conflicts: conflicts.value } : {}),
          ...(syncError.value ? { error: syncError.value } : {}),
        }
      : cloudSnippets.value
    const json = JSON.stringify(payload)
    lastObservedStorageJson = json
    safeSetItem(key, json)
  }

  function mergeConflicts(remote: readonly PromptSnippet[], newlyDetected: readonly PromptSnippetConflict[]): PromptSnippetConflict[] {
    const next: PromptSnippetConflict[] = []
    const claimed = new Set(conflicts.value.map(c => c.remote?.id ?? c.id).filter(id => remote.some(r => r.id === id)))
    for (const current of conflicts.value) {
      const match = remote.find(item => (current.remote && item.id === current.remote.id) || item.id === current.id)
        ?? remote.find(item => !claimed.has(item.id) && current.local !== null
          && (item.id === current.local.id || item.command.toLowerCase() === current.local.command.toLowerCase()))
      if ((current.local === null && !match) || (current.local && match && snippetFingerprint(current.local) === snippetFingerprint(match))) continue
      if (match) claimed.add(match.id)
      next.push({ id: current.id, local: current.local, remote: match ?? null })
    }
    for (const detected of newlyDetected) {
      const deleteIdx = detected.remote ? next.findIndex(e => e.local === null && e.remote?.id === detected.remote!.id) : -1
      if (deleteIdx >= 0) next[deleteIdx] = detected
      else if (!next.some(e => e.id === detected.id)) {
        const remoteTaken = detected.remote && next.some(e => e.remote?.id === detected.remote!.id)
        next.push(remoteTaken ? { id: detected.id, local: detected.local, remote: null } : detected)
      }
    }
    return next
  }

  function adoptRemoteBaseline(remote: PromptSnippet[], nextRevision: number, extras: readonly PromptSnippet[] = []): void {
    revision = nextRevision; base = buildBaseMap(remote)
    cloudSnippets.value = extras.length ? [...remote, ...extras] : remote
    conflicts.value = []; dirty = extras.length > 0; syncError.value = undefined
    persist()
    if (!dirty) syncState.value = "synced"
  }

  function reconcileRemote(snapshot: PromptSnippetsSnapshot): void {
    if (revision !== null && snapshot.revision < revision) return
    const remote = normalizePromptSnippets(snapshot.snippets)
    const shouldMigrate = migratingLocal
    migratingLocal = false

    if (!dirty && conflicts.value.length === 0) {
      if (revision === null && shouldMigrate && cloudSnippets.value.length > 0) {
        if (snapshot.revision === 0 && remote.length === 0) {
          revision = 0; base = {}; dirty = true; persist()
          return
        }
        const remoteIds = new Set(remote.map(item => item.id))
        const remoteCommands = new Set(remote.map(item => item.command.toLowerCase()))
        const extras = cloudSnippets.value.filter(item => !remoteIds.has(item.id) && !remoteCommands.has(item.command.toLowerCase()))
        adoptRemoteBaseline(remote, snapshot.revision, extras)
        return
      }
      adoptRemoteBaseline(remote, snapshot.revision)
      return
    }

    const { mergedCloud, conflicts: newlyDetected } = rebaseThreeWay(base, cloudSnippets.value, remote)
    const mergedConflicts = mergeConflicts(remote, newlyDetected)
    revision = snapshot.revision; base = buildBaseMap(remote)
    cloudSnippets.value = mergedCloud
    conflicts.value = mergedConflicts
    dirty = !matchesBase(mergedCloud, base)
    if (!dirty) syncError.value = undefined
    persist()
    if (!dirty) syncState.value = idleSyncState()
  }

  async function pull(): Promise<void> {
    const current = context
    if (!current) return
    const token = ++pullToken, currentGeneration = generation
    pullPending = true; syncState.value = "syncing"; syncError.value = undefined
    let snapshot: PromptSnippetsSnapshot
    try { snapshot = await current.central.promptSnippets() }
    catch (error) {
      if (token === pullToken && current === context && currentGeneration === generation) { pullPending = false; failSync(error, false) }
      return
    }
    if (token !== pullToken || current !== context || currentGeneration !== generation) return
    pullPending = false
    reconcileRemote(snapshot)
    if (dirty) await push()
  }

  async function push(): Promise<void> {
    const current = context
    if (!current || !dirty || pullPending) return
    if (revision === null) { await pull(); return }
    if (pushRunning) { pushQueued = true; return }
    pushRunning = true
    const currentGeneration = generation
    let conflictRetries = 0
    try {
      while (current === context && currentGeneration === generation && dirty && revision !== null) {
        pushQueued = false
        const cloud = cloudSnippets.value
        if (!isCloudValidPayload(cloud)) { failSync(CLOUD_LIMIT_ERROR); return }
        const payload: RemotePromptSnippet[] = cloud.map(snippet => ({ ...snippet }))
        let saved: PromptSnippetsSnapshot
        try { saved = await current.central.updatePromptSnippets(payload, revision) }
        catch (error) {
          if (current !== context || currentGeneration !== generation) return
          if (isConflictError(error) && conflictRetries < MAX_CONFLICT_RETRIES) {
            conflictRetries++
            let latest: PromptSnippetsSnapshot
            try { latest = await current.central.promptSnippets() }
            catch (pullError) { if (current === context && currentGeneration === generation) failSync(pullError); return }
            if (current !== context || currentGeneration !== generation) return
            reconcileRemote(latest)
            continue
          }
          failSync(error)
          return
        }
        if (current !== context || currentGeneration !== generation) return
        const normalizedSaved = normalizePromptSnippets(saved.snippets)
        revision = saved.revision; base = buildBaseMap(normalizedSaved)
        if (matchesBase(cloudSnippets.value, base)) {
          cloudSnippets.value = normalizedSaved
          dirty = false; syncError.value = undefined
          persist()
          syncState.value = idleSyncState()
          break
        }
        dirty = true
        persist()
      }
    } finally {
      pushRunning = false
      if (pushQueued && dirty && !pullPending) { pushQueued = false; void push() }
    }
  }

  function connect(scope: string): void {
    const currentAccount = accountRef.value
    if (!currentAccount) return
    resetScope(scope, currentAccount.central)
    const canMigrateLocal = purgeLegacyAccountMirror()
    const scopedRaw = safeGetItem(scopeStorageKey(scope))
    if (scopedRaw !== null) {
      migratingLocal = false
      applyScopedStorage(scopedRaw, false)
    } else {
      const migrated = canMigrateLocal ? parseLocalSnippets(safeGetItem(PROMPT_SNIPPETS_STORAGE_KEY)) : []
      revision = null; base = {}; dirty = false; migratingLocal = migrated.length > 0
      conflicts.value = []
      cloudSnippets.value = migrated
    }
    syncError.value = undefined
    syncState.value = "syncing"
    void pull()
  }

  function switchLocal(): void {
    resetScope()
    revision = null; base = {}; dirty = false; migratingLocal = false
    conflicts.value = []
    if (purgeLegacyAccountMirror()) {
      const localRaw = safeGetItem(PROMPT_SNIPPETS_STORAGE_KEY)
      lastObservedStorageJson = localRaw
      cloudSnippets.value = parseLocalSnippets(localRaw)
    } else {
      cloudSnippets.value = []
      lastObservedStorageJson = "[]"
      safeSetItem(PROMPT_SNIPPETS_STORAGE_KEY, "[]")
    }
    syncState.value = "local"
    syncError.value = undefined
  }

  function commitCloud(nextCloud: PromptSnippet[]): void {
    migratingLocal = false
    cloudSnippets.value = nextCloud
    if (!activeScope || !context) { persist(); return }
    dirty = revision === null || !matchesBase(nextCloud, base)
    syncError.value = undefined
    persist()
    if (!dirty) { syncState.value = idleSyncState(); return }
    syncState.value = "syncing"
    if (!pullPending) void push()
  }

  function releaseReplacedRemoteSlots(
    entries: readonly PromptSnippetConflict[],
    replacedIds: ReadonlySet<string>,
    claimedCommand?: string,
  ): PromptSnippetConflict[] {
    const next: PromptSnippetConflict[] = []
    for (const entry of entries) {
      const slotReplaced = !!entry.remote && (
        replacedIds.has(entry.remote.id)
        || (!!claimedCommand && entry.remote.command.toLowerCase() === claimedCommand)
      )
      if (!slotReplaced) {
        next.push(entry)
        continue
      }
      if (entry.local !== null) next.push({ ...entry, remote: null })
    }
    return next
  }

  function applyAuthoritativeLocal(localItem: PromptSnippet, ownConflict?: PromptSnippetConflict): void {
    const key = localItem.command.toLowerCase()
    const displaced = cloudSnippets.value.find(item =>
      item.command.toLowerCase() === key
      && item.id !== localItem.id
      && item.id !== ownConflict?.id
      && item.id !== ownConflict?.remote?.id)
    if (displaced) {
      const clearOldIds = new Set<string>([
        localItem.id,
        ...(ownConflict ? [ownConflict.id] : []),
        ...(ownConflict?.remote && (ownConflict.remote.id === localItem.id || ownConflict.remote.id === ownConflict.id)
          ? [ownConflict.remote.id]
          : []),
      ])
      const nextCloud = cloudSnippets.value.filter(item => !clearOldIds.has(item.id))
      const others = releaseReplacedRemoteSlots(conflicts.value.filter(c => c !== ownConflict), clearOldIds)
      conflicts.value = [...others, { id: localItem.id, local: localItem, remote: displaced }]
      commitCloud(nextCloud)
      return
    }
    const removeIds = new Set<string>([
      localItem.id,
      ...(ownConflict ? [ownConflict.id] : []),
      ...(ownConflict?.local ? [ownConflict.local.id] : []),
    ])
    if (ownConflict?.remote && (
      ownConflict.remote.id === localItem.id
      || ownConflict.remote.id === ownConflict.id
      || ownConflict.remote.command.toLowerCase() === key
    )) {
      removeIds.add(ownConflict.remote.id)
    }
    const nextCloud = replaceOrRemoveSnippet([...cloudSnippets.value], localItem, [...removeIds])
    conflicts.value = releaseReplacedRemoteSlots(
      conflicts.value.filter(c => c !== ownConflict && !(c.local === null && c.remote?.id === localItem.id)),
      removeIds,
      key,
    )
    commitCloud(nextCloud)
  }

  function create(input: PromptSnippetInput): PromptSnippet {
    const command = promptSnippetCommand(input.command)
    const snippet: PromptSnippet = { id: crypto.randomUUID(), command, description: input.description?.trim() ?? "", content: input.content }
    const deletedSlot = conflicts.value.find(c => c.local === null && c.remote?.command.toLowerCase() === command.toLowerCase())
    applyAuthoritativeLocal(snippet, deletedSlot)
    return snippet
  }

  function update(id: string, input: PromptSnippetInput): void {
    const updated: PromptSnippet = {
      id,
      command: promptSnippetCommand(input.command),
      description: input.description?.trim() ?? "",
      content: input.content,
    }
    applyAuthoritativeLocal(updated, conflicts.value.find(c => c.id === id || c.local?.id === id))
  }

  function remove(id: string): void {
    const ownConflict = conflicts.value.find(c => c.id === id || c.local?.id === id)
    const removeIds = new Set<string>([id])
    if (ownConflict?.remote && (ownConflict.remote.id === id || ownConflict.remote.command.toLowerCase() === ownConflict.local?.command.toLowerCase())) {
      removeIds.add(ownConflict.remote.id)
    }
    conflicts.value = releaseReplacedRemoteSlots(
      conflicts.value.filter(c => c !== ownConflict && c.id !== id && c.local?.id !== id),
      removeIds,
    )
    commitCloud(cloudSnippets.value.filter(snippet => !removeIds.has(snippet.id)))
  }

  function resolveConflict(conflictId: string, choice: "local" | "remote"): void {
    const target = conflicts.value.find(entry => entry.id === conflictId)
    if (!target) return
    if (choice === "remote") {
      const nextCloud = target.remote
        ? replaceOrRemoveSnippet([...cloudSnippets.value], { ...target.remote }, [target.id, target.local?.id, target.remote.id])
        : cloudSnippets.value.filter(item => item.id !== target.id && item.id !== target.local?.id)
      const remoteKey = target.remote?.command.toLowerCase()
      conflicts.value = conflicts.value
        .filter(entry => entry.id !== conflictId)
        .map(entry => (remoteKey && target.remote && entry.local?.command.toLowerCase() === remoteKey
          ? { ...entry, remote: { ...target.remote } }
          : entry))
      commitCloud(nextCloud)
      return
    }
    if (target.local === null) {
      const removeIds = new Set<string>([target.id, ...(target.remote ? [target.remote.id] : [])])
      conflicts.value = releaseReplacedRemoteSlots(conflicts.value.filter(entry => entry.id !== conflictId), removeIds)
      commitCloud(cloudSnippets.value.filter(item => !removeIds.has(item.id)))
      return
    }
    applyAuthoritativeLocal({ ...target.local }, target)
  }

  function syncNow(): void {
    if (dirty && revision !== null && !pullPending) void push()
    else void pull()
  }

  function retrySync(): void {
    if (!context) return
    syncState.value = "syncing"; syncError.value = undefined
    syncNow()
  }

  watch([accountRef, () => accountRef.value?.ready.value ?? false, loginScope], ([current, ready, scope]) => {
    if (!current || !ready || disposed) return
    if (scope) { if (scope !== activeScope || !context) connect(scope); initialized = true }
    else { if (!initialized || activeScope !== undefined) switchLocal(); initialized = true }
  }, { flush: "sync" })

  function attachAccount(next: AccountSession): void {
    if (disposed || !next.ready || !next.account || accountRef.value === next) return
    resetScope()
    unsubscribeCentral?.()
    initialized = false
    accountRef.value = next
    unsubscribeCentral = next.central.onEvent(event => {
      if (!disposed && next.ready.value && event.type === "connection" && event.connected && context) syncNow()
    })
  }

  useEventListener("storage", (event: StorageEvent) => {
    if (disposed || (event.storageArea && event.storageArea !== localStorage)) return
    const key = activeScope ? scopeStorageKey(activeScope) : PROMPT_SNIPPETS_STORAGE_KEY
    if (event.key !== key || event.newValue === lastObservedStorageJson || safeGetItem(key) !== event.newValue) return
    if (!activeScope || !context) {
      lastObservedStorageJson = event.newValue
      const next = parseLocalSnippets(event.newValue)
      if (!sameSnippets(next, cloudSnippets.value)) cloudSnippets.value = next
      return
    }
    if (event.newValue === null || !applyScopedStorage(event.newValue, true)) return
    syncState.value = syncError.value ? "error" : dirty ? "syncing" : idleSyncState()
  })

  onScopeDispose(() => {
    disposed = true; resetScope()
    unsubscribeCentral?.()
  })

  return { snippets, cloudSnippets, conflicts, create, update, remove, resolveConflict, syncState, syncError, retrySync, attachAccount }
})

export type PromptSnippetsStore = ReturnType<typeof definePromptSnippetsStore>
export const promptSnippetsStoreKey: InjectionKey<PromptSnippetsStore> = Symbol("deskfleet prompt snippets")

/** Registered prompt shortcuts belong to the viewing user and sync across every surface of the signed-in account. */
export function usePromptSnippetsStore(pinia?: Pinia): PromptSnippetsStore {
  const shared = !pinia && hasInjectionContext() ? inject(promptSnippetsStoreKey, undefined) : undefined
  const store = shared ?? definePromptSnippetsStore(pinia)
  if (hasInjectionContext()) {
    const session = useAccountSession()
    if (session) store.attachAccount(session)
  }
  return store
}
