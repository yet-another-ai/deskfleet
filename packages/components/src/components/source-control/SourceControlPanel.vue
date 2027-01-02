<script setup lang="ts">
import { AlertTriangle, GitBranch, LoaderCircle, RefreshCw, ShieldCheck, Undo2, X } from "@lucide/vue"
import { storeToRefs } from "pinia"
import { DialogTitle, SplitterGroup, SplitterPanel, SplitterResizeHandle } from "reka-ui"
import { computed, onBeforeUnmount, reactive, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import {
  GIT_WORKSPACE_UNTRUSTED_CODE,
  type GitCheckout,
  type GitCommitDetail,
  type GitCommitFileDiff,
  type GitCommitNode,
  type GitFileChange,
  type GitLogScope,
  type GitOperationState,
} from "@deskfleet/protocol/git"
import { useRouteWorktree } from "../../composables/useRouteWorktree.ts"
import { useSessionGit } from "../../composables/useSessionGit.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"
import GitDiffView from "../details/GitDiffView.vue"
import { gitDiffCardKey } from "../details/git-diff-card.ts"
import { useGitDiffWorker } from "../details/useGitDiffWorker.ts"
import CommitComposer from "./CommitComposer.vue"
import CommitGraphView from "./CommitGraphView.vue"
import WorkingTreeList from "./WorkingTreeList.vue"
import { groupWorkingTreeChanges, type GitWriteActivity } from "./working-tree.ts"

const props = withDefaults(defineProps<{ windowed?: boolean; standalone?: boolean; active?: boolean }>(), { active: true })

const { t } = useI18n()
const worktree = useRouteWorktree()
const agents = useAgentSessionsStore()
const fleet = useFleetStore()
const layout = useLayoutStore()
const { compact } = storeToRefs(layout)

const unavailable = computed(() => {
  const session = worktree.value && agents.sessions[worktree.value.session.id]
  const archiveState = session?.archiveState ?? worktree.value?.session.archiveState
  if (archiveState && archiveState !== "active") return t(archiveState === "archived" ? "agent.archived" : "agent.archiving")
  if (session && session.lifecycle !== "ready") return t(`agent.lifecycle.${session.lifecycle}`)
  return null
})

// Dockview keeps hidden tabs mounted. Preserve Source Control across tab switches,
// but don't start a new Session's Git work until its Source Control tab is visible.
const mountedSessionId = computed<string | undefined>(previous => {
  const id = worktree.value?.session.id
  if (unavailable.value || (!props.active && previous !== id)) return undefined
  return id
})
const sessionId = computed(() => mountedSessionId.value ?? "")
const enabled = computed(() => Boolean(mountedSessionId.value && worktree.value?.machine.online))

const workspaceLocation = computed(() => worktree.value?.workspace ? fleet.findWorkspace(worktree.value.workspace.id) : null)
const agentWorking = computed(() => Boolean(sessionId.value && agents.isWorking(sessionId.value)))

const prepareDiff = useGitDiffWorker()
const { snapshot, loading, error, connected, cards, expand, collapse, refresh } = useSessionGit(
  sessionId,
  enabled,
  "uncommitted",
)

const repositories = computed(() => snapshot.value?.repositories ?? [])
const activeRepositoryId = ref<string | null>(null)
watch(repositories, (list) => {
  if (!list.length) {
    activeRepositoryId.value = null
    return
  }
  if (!activeRepositoryId.value || !list.some(repo => repo.id === activeRepositoryId.value)) {
    activeRepositoryId.value = list[0]!.id
  }
}, { immediate: true })

const activeRepository = computed(() => repositories.value.find(repo => repo.id === activeRepositoryId.value) ?? repositories.value[0] ?? null)
const workspaceTrusted = computed(() => Boolean(snapshot.value?.workspaceTrusted ?? workspaceLocation.value?.workspace.trusted))
const activeHooksTrusted = computed(() => Boolean(activeRepository.value?.hooksTrusted ?? workspaceTrusted.value))
const needsWorkspaceTrust = computed(() => Boolean(workspaceLocation.value && !workspaceTrusted.value))
const changeGroups = computed(() => groupWorkingTreeChanges(activeRepository.value?.changes ?? []))
const conflictedCount = computed(() => changeGroups.value.conflicted.length)
const stagedCount = computed(() => changeGroups.value.staged.length)
const unstagedCount = computed(() => changeGroups.value.unstaged.length + changeGroups.value.untracked.length)

interface RepositoryAction {
  draft: string
  amend: boolean
  busy?: GitWriteActivity
  error?: string
  output?: string
}
const scope = computed(() => JSON.stringify([
  fleet.catalogIdentity?.teamId, worktree.value?.machine.id, worktree.value?.workspace?.id, sessionId.value,
]))
const actions = new Map<string, RepositoryAction>()
watch(scope, () => actions.clear(), { flush: "sync" })
const action = computed(() => {
  const key = JSON.stringify([scope.value, activeRepository.value?.id])
  let state = actions.get(key)
  if (!state) {
    state = reactive<RepositoryAction>({ draft: "", amend: false })
    actions.set(key, state)
  }
  return state
})

const selectedFile = ref<{ repositoryId: string; change: GitFileChange } | null>(null)
const selectedFileKey = computed(() => selectedFile.value ? gitDiffCardKey(selectedFile.value.repositoryId, selectedFile.value.change.path, selectedFile.value.change.kind) : null)
const selectedFileCard = computed(() => selectedFileKey.value ? cards.value.get(selectedFileKey.value) ?? null : null)

watch([activeRepositoryId, scope], clearSelectedFile)

watch(activeRepository, (repo) => {
  const current = selectedFile.value
  if (!current || !repo || current.repositoryId !== repo.id) return
  const exact = repo.changes.find(item => item.path === current.change.path && item.kind === current.change.kind)
  if (exact) {
    selectedFile.value = { repositoryId: repo.id, change: exact }
    return
  }
  const samePath = repo.changes.find(item => item.path === current.change.path)
  if (samePath) {
    collapse(current.repositoryId, current.change.path, current.change.kind)
    selectedFile.value = { repositoryId: repo.id, change: samePath }
    expand(repo.id, samePath)
    return
  }
  const changesIncomplete = repo.changesIncomplete ?? Boolean(repo.error)
  if (changesIncomplete) return
  const migrated = repo.changes.find(item => item.previousPath === current.change.path)
    ?? (current.change.previousPath ? repo.changes.find(item => item.path === current.change.previousPath) : undefined)
  collapse(current.repositoryId, current.change.path, current.change.kind)
  if (migrated) {
    selectedFile.value = { repositoryId: repo.id, change: migrated }
    expand(repo.id, migrated)
  } else {
    selectedFile.value = null
  }
})

function clearSelectedFile(): void {
  if (selectedFile.value) {
    collapse(selectedFile.value.repositoryId, selectedFile.value.change.path, selectedFile.value.change.kind)
    selectedFile.value = null
  }
}

function toggleFilePreview(change: GitFileChange): void {
  const repo = activeRepository.value
  if (!repo) return
  const key = gitDiffCardKey(repo.id, change.path, change.kind)
  if (selectedFileKey.value === key) {
    clearSelectedFile()
    return
  }
  clearSelectedFile()
  selectedFile.value = { repositoryId: repo.id, change }
  expand(repo.id, change)
}

type Write =
  | { kind: "commit"; payload: { message: string; amend: boolean; stageAllIfEmpty: boolean; pushAfter: boolean } }
  | { kind: "stage" | "unstage"; paths?: string[] }
  | { kind: "push" | "fetch" | "pull" }
  | { kind: "discard"; path: string; changeKind: "unstaged" | "untracked" }
  | { kind: "abort"; operation: GitOperationState }
  | { kind: "trust-only" }
interface Intent {
  epoch: number
  state: RepositoryAction
  request: { sessionId: string; repositoryId: string; expectedCheckout: GitCheckout }
  write: Write
}
type ConfirmTarget =
  | { kind: "discard"; path: string; changeKind: "unstaged" | "untracked" }
  | { kind: "abort"; operation: GitOperationState }
const confirmDialog = useTemplateRef<InstanceType<typeof UiDialog>>("confirmDialog")
const confirmCancelButton = useTemplateRef<InstanceType<typeof UiButton>>("confirmCancelButton")
const pendingTrust = shallowRef<Intent>()
const pendingConfirmation = shallowRef<Intent>()
const confirmDialogOpen = ref(false)
const confirmTarget = shallowRef<ConfirmTarget>()
const trusting = ref(false)
const trustError = ref<string | null>(null)
let epoch = 0

// A checkout can be selected again while an old trust, confirmation, stage or
// commit response is pending. Only a continuation of the original intent may write.
function invalidateIntent(): void {
  epoch++
  pendingTrust.value = undefined
  pendingConfirmation.value = undefined
  confirmDialogOpen.value = false
  confirmTarget.value = undefined
  trusting.value = false
}
watch([scope, () => activeRepository.value?.id, () => activeRepository.value?.branch, enabled, connected], invalidateIntent, { flush: "sync" })
onBeforeUnmount(() => { epoch++ })

function promptWorkspaceTrust(intent: Intent): void {
  pendingTrust.value = intent
  trustError.value = null
}

// A push can request trust while the previous dialog is still fading out.
// Dismiss at the user's request so a delayed close cannot clear the retry.
function onTrustOpenChange(open: boolean): void {
  if (!open) pendingTrust.value = undefined
}

function focusSafeCancel(event: Event): void {
  const el = (confirmCancelButton.value as { $el?: unknown } | null)?.$el
  if (el instanceof HTMLElement) {
    event.preventDefault()
    el.focus()
  }
}

function confirmDestructiveIntent(): void {
  const intent = pendingConfirmation.value
  if (!intent || intent.epoch !== epoch) return
  pendingConfirmation.value = undefined
  confirmDialog.value?.close()
  void executeWrite(intent)
}
async function confirmWorkspaceTrust(): Promise<void> {
  const intent = pendingTrust.value
  const ws = workspaceLocation.value?.workspace
  if (!ws || !intent || intent.epoch !== epoch || trusting.value) return
  trusting.value = true
  trustError.value = null
  try {
    await fleet.updateWorkspace(ws.id, ws.name, ws.directories.map(({ path }) => ({ path })), true)
    if (pendingTrust.value !== intent || intent.epoch !== epoch) return
    pendingTrust.value = undefined
    if (intent.write.kind === "trust-only") void refresh()
    else void executeWrite(intent)
  } catch (reason) {
    if (intent.epoch === epoch) trustError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (intent.epoch === epoch) trusting.value = false
  }
}

function requestDiscard(change: GitFileChange): void {
  if ((change.kind !== "unstaged" && change.kind !== "untracked") || change.status === "conflicted" || change.path.endsWith("/")) return
  requestWrite({ kind: "discard", path: change.path, changeKind: change.kind })
}

function requestWrite(write: Write): void {
  const repo = activeRepository.value
  if (!repo || !enabled.value || !connected.value || !sessionId.value || action.value.busy
    || pendingTrust.value || pendingConfirmation.value) return
  if (write.kind === "commit" && conflictedCount.value > 0) return
  const expectedCheckout: GitCheckout = { branch: repo.branch, head: repo.head }
  if (write.kind === "commit") expectedCheckout.operationState = repo.operationState ?? null
  const request = { sessionId: sessionId.value, repositoryId: repo.id, expectedCheckout }
  const intent = { request, state: action.value, epoch, write }
  if (write.kind === "discard" || write.kind === "abort") {
    pendingConfirmation.value = intent
    confirmTarget.value = write
    confirmDialogOpen.value = true
  } else if (write.kind === "trust-only" || ((write.kind === "commit" || write.kind === "push") && needsWorkspaceTrust.value)) {
    promptWorkspaceTrust(intent)
  } else void executeWrite(intent)
}

async function executeWrite(intent: Intent): Promise<void> {
  const { request, state, write } = intent
  if (intent.epoch !== epoch || state.busy || write.kind === "trust-only") return
  state.busy = write.kind === "unstage" ? "stage" : write.kind
  state.error = undefined
  if (write.kind === "commit" || write.kind === "fetch" || write.kind === "pull" || write.kind === "abort") {
    state.output = undefined
  }
  let next = intent
  try {
    if (write.kind === "stage" || write.kind === "unstage") {
      const change = { ...request, ...(write.paths ? { paths: write.paths } : { all: true }) }
      if (write.kind === "stage") await agents.gitStage(change)
      else await agents.gitUnstage(change)
      return
    }
    if (write.kind === "discard") {
      await agents.gitDiscard({ ...request, path: write.path, kind: write.changeKind })
      return
    }
    if (write.kind === "abort") {
      const result = await agents.gitAbort(request)
      state.output = result.output ?? t(`sourceControl.abortSuccess.${result.operation}`)
      return
    }
    if (write.kind === "fetch") {
      const result = await agents.gitFetch(request)
      state.output = result.output ?? t("sourceControl.fetchSuccess", { remote: result.remote })
      return
    }
    if (write.kind === "pull") {
      const result = await agents.gitPull(request)
      state.output = result.output ?? t("sourceControl.pullSuccess", { remote: result.remote, branch: result.branch })
      return
    }
    if (write.kind === "commit") {
      if (conflictedCount.value > 0) throw new Error(t("sourceControl.unresolvedConflictsHint", { count: conflictedCount.value }))
      const { payload } = write
      if (request.expectedCheckout.operationState !== (activeRepository.value?.operationState ?? null)
        || (payload.stageAllIfEmpty && stagedCount.value > 0)) {
        throw new Error(t("sourceControl.commitStateChanged"))
      }
      if (payload.stageAllIfEmpty) {
        await agents.gitStage({ ...request, all: true })
        if (epoch !== intent.epoch) return
        next = { ...intent, write: { kind: "commit", payload: { ...payload, stageAllIfEmpty: false } } }
      }
      const result = await agents.gitCommit({ ...request, message: payload.message, ...(payload.amend ? { amend: true } : {}) })
      if (state.draft === payload.message) state.draft = ""
      state.output = result.output ?? (result.oid
        ? t("sourceControl.commitSuccess", { oid: result.oid.slice(0, 7) })
        : t("sourceControl.committedLocally"))
      if (epoch !== intent.epoch) return
      clearSelectedFile()
      if (!payload.pushAfter) return
      if (!result.oid) {
        state.error = t("sourceControl.commitIdUnavailable")
        return
      }
      // Trust may be revoked between writes. Retrying push must never replay the commit.
      next = {
        ...intent, write: { kind: "push" },
        request: { ...request, expectedCheckout: { branch: request.expectedCheckout.branch, head: result.oid } },
      }
    }
    state.busy = "push"
    const result = await agents.gitPush(next.request)
    state.output = result.output ?? t("sourceControl.pushSuccess", { remote: result.remote, branch: result.branch })
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : String(reason)
    if (intent.epoch === epoch && message.includes(GIT_WORKSPACE_UNTRUSTED_CODE) && workspaceLocation.value) promptWorkspaceTrust(next)
    else state.error = message
  } finally {
    state.busy = undefined
    if (intent.epoch === epoch) {
      if (write.kind === "stage" || write.kind === "unstage" || write.kind === "discard") void refresh()
      else void refreshAll()
    }
  }
}

// Commit tree state
const LOG_PAGE_SIZE = 50
const logScope = ref<GitLogScope>("head")
const commits = ref<GitCommitNode[]>([])
const logHasMore = ref(false)
const logLoading = ref(false)
const logLoadingMore = ref(false)
const logError = ref<string | null>(null)
const selectedCommitOid = ref<string | null>(null)
const commitDetail = ref<GitCommitDetail | null>(null)
const commitDetailLoading = ref(false)
const commitDetailError = ref<string | null>(null)
const selectedCommitFile = ref<string | null>(null)
const commitFileDiff = ref<GitCommitFileDiff | null>(null)
const commitFileDiffLoading = ref(false)
const commitFileDiffError = ref<string | null>(null)
let logGeneration = 0

function resetLog(): void {
  logGeneration++
  commits.value = []
  logHasMore.value = false
  logError.value = null
  selectedCommitOid.value = null
  commitDetail.value = null
  commitDetailError.value = null
  selectedCommitFile.value = null
  commitFileDiff.value = null
  commitFileDiffError.value = null
}

async function loadLog(append: boolean): Promise<void> {
  const repo = activeRepository.value
  if (!repo || !sessionId.value || !enabled.value || !connected.value) return
  const token = ++logGeneration
  if (append) logLoadingMore.value = true
  else logLoading.value = true
  logError.value = null
  try {
    const result = await agents.gitLog({
      sessionId: sessionId.value,
      repositoryId: repo.id,
      scope: logScope.value,
      limit: LOG_PAGE_SIZE,
      skip: append ? commits.value.length : 0,
    })
    if (token !== logGeneration) return
    commits.value = append ? [...commits.value, ...result.commits] : result.commits
    logHasMore.value = result.hasMore
  } catch (reason) {
    if (token === logGeneration) logError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (token === logGeneration) {
      logLoading.value = false
      logLoadingMore.value = false
    }
  }
}

watch([activeRepositoryId, sessionId, logScope, () => activeRepository.value?.head, connected, enabled], ([repoId, , , , isConnected, isEnabled], previous) => {
  const scopeOrRepoChanged = !previous || previous[0] !== repoId || previous[1] !== sessionId.value || previous[2] !== logScope.value
  if (scopeOrRepoChanged) resetLog()
  if (!repoId || !isConnected || !isEnabled) return
  void loadLog(false)
}, { immediate: true })

async function selectCommit(oid: string): Promise<void> {
  if (selectedCommitOid.value === oid) {
    selectedCommitOid.value = null
    selectedCommitFile.value = null
    commitFileDiff.value = null
    return
  }
  selectedCommitOid.value = oid
  selectedCommitFile.value = null
  commitFileDiff.value = null
  commitDetailError.value = null
  const repo = activeRepository.value
  if (!repo || !sessionId.value) return
  commitDetailLoading.value = true
  try {
    const detail = await agents.gitCommitDetail({ sessionId: sessionId.value, repositoryId: repo.id, oid })
    if (selectedCommitOid.value === oid) commitDetail.value = detail
  } catch (reason) {
    if (selectedCommitOid.value === oid) commitDetailError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (selectedCommitOid.value === oid) commitDetailLoading.value = false
  }
}

async function selectCommitFile(oid: string, path: string, previousPath?: string): Promise<void> {
  if (selectedCommitFile.value === path) {
    selectedCommitFile.value = null
    commitFileDiff.value = null
    return
  }
  selectedCommitFile.value = path
  commitFileDiff.value = null
  commitFileDiffError.value = null
  const repo = activeRepository.value
  if (!repo || !sessionId.value) return
  commitFileDiffLoading.value = true
  try {
    const diff = await agents.gitCommitDiff({
      sessionId: sessionId.value,
      repositoryId: repo.id,
      oid,
      path,
      ...(previousPath ? { previousPath } : {}),
    })
    if (selectedCommitOid.value === oid && selectedCommitFile.value === path) commitFileDiff.value = diff
  } catch (reason) {
    if (selectedCommitOid.value === oid && selectedCommitFile.value === path) {
      commitFileDiffError.value = reason instanceof Error ? reason.message : String(reason)
    }
  } finally {
    if (selectedCommitOid.value === oid && selectedCommitFile.value === path) commitFileDiffLoading.value = false
  }
}

function refreshAll(): void {
  void refresh()
  void loadLog(false)
}
</script>

<template>
  <aside
    :aria-label="t('sourceControl.title')"
    class="relative flex h-full w-full shrink-0 flex-col bg-ui-canvas"
    :class="!windowed && 'border-l border-ui-border'"
    data-source-control-panel
  >
    <div v-if="!windowed" class="titlebar-overlay-inset app-drag flex h-12 shrink-0 items-center pl-4">
      <h2 class="m-0 flex-1 text-[13px] font-medium">{{ t("sourceControl.title") }}</h2>
      <UiButton v-if="compact" variant="ghost" size="icon" :label="t('toolbar.hidePanel')" @click="layout.toggleDetails()">
        <X :size="16" :stroke-width="1.75" aria-hidden="true" />
      </UiButton>
    </div>

    <div v-if="!worktree || unavailable" class="flex min-h-0 flex-1 flex-col px-4 pt-2">
      <p class="m-0 text-[13px] text-ui-text-muted">{{ unavailable ?? t("panel.noWorktree") }}</p>
    </div>
    <div v-else-if="!worktree.machine.online" class="flex min-h-0 flex-1 flex-col px-4 pt-2">
      <p class="m-0 text-[13px] text-ui-text-muted" role="status">{{ t("panel.gitUnavailable") }}</p>
    </div>
    <div v-else-if="!mountedSessionId" class="flex min-h-0 flex-1 flex-col" />
    <div v-else class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div class="flex shrink-0 items-center justify-between gap-2 border-b border-ui-border px-3 py-1.5">
        <div class="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
          <GitBranch :size="14" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <select
            v-if="repositories.length > 1"
            v-model="activeRepositoryId"
            class="ui-input !h-6 min-w-0 max-w-44 truncate !py-0 !text-xs"
            :aria-label="t('sourceControl.selectRepository')"
            data-sc-repo-select
          >
            <option v-for="repo in repositories" :key="repo.id" :value="repo.id">{{ repo.root.split(/[\\/]/u).at(-1) || repo.root }}</option>
          </select>
          <span v-if="activeRepository" class="truncate font-mono text-ui-text" :title="activeRepository.head ?? undefined">
            {{ activeRepository.branch ?? t("panel.detachedHead") }}
          </span>
          <span v-if="activeRepository?.upstream" class="hidden truncate font-mono text-[11px] text-ui-text-faint sm:inline" :title="activeRepository.upstream">
            → {{ activeRepository.upstream }}
          </span>
        </div>
        <UiButton variant="ghost" size="icon" class="!h-6 !w-6 shrink-0" :label="t('panel.refreshGit')" :disabled="loading" @click="refreshAll">
          <RefreshCw :size="14" :stroke-width="1.75" aria-hidden="true" />
        </UiButton>
      </div>

      <p v-if="loading && !snapshot" class="m-0 flex items-center gap-2 px-3 py-3 text-xs text-ui-text-muted" role="status">
        <LoaderCircle :size="14" class="animate-spin" aria-hidden="true" />{{ t("panel.gitLoading") }}
      </p>
      <p v-else-if="error && !activeRepository" class="m-0 px-3 py-2 text-xs text-ui-danger" role="alert">{{ error }}</p>
      <p v-else-if="!activeRepository" class="m-0 px-3 py-3 text-xs text-ui-text-faint">{{ t("panel.notGit") }}</p>

      <SplitterGroup v-else direction="vertical" class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <SplitterPanel id="sc-changes-panel" :order="1" :default-size="56" :min-size="25" class="flex min-h-0 min-w-0 flex-col overflow-hidden">
          <CommitComposer
            :key="activeRepository.id"
            v-model:message="action.draft"
            v-model:amend="action.amend"
            :branch="activeRepository.branch"
            :upstream="activeRepository.upstream"
            :ahead="activeRepository.ahead"
            :behind="activeRepository.behind"
            :staged-count="stagedCount"
            :unstaged-count="unstagedCount"
            :conflicted-count="conflictedCount"
            :operation-state="activeRepository.operationState"
            :agent-working="agentWorking"
            :workspace-trusted="workspaceTrusted"
            :hooks-trusted="activeHooksTrusted"
            :has-workspace="Boolean(workspaceLocation)"
            :busy="action.busy"
            :disabled="!connected"
            :error="action.error ?? activeRepository.error ?? error"
            :output="action.output"
            @commit="payload => requestWrite({ kind: 'commit', payload })"
            @push="requestWrite({ kind: 'push' })"
            @fetch="requestWrite({ kind: 'fetch' })"
            @pull="requestWrite({ kind: 'pull' })"
            @abort-operation="activeRepository.operationState && requestWrite({ kind: 'abort', operation: activeRepository.operationState })"
            @trust-workspace="requestWrite({ kind: 'trust-only' })"
          />

          <WorkingTreeList
            :repository-id="activeRepository.id"
            :changes="changeGroups"
            :selected-key="selectedFileKey"
            :busy="!!action.busy"
            :disabled="!connected"
            @stage="paths => requestWrite({ kind: 'stage', paths })"
            @unstage="paths => requestWrite({ kind: 'unstage', paths })"
            @unstage-all="requestWrite({ kind: 'unstage' })"
            @discard="requestDiscard"
            @select="toggleFilePreview"
          />

          <div v-if="selectedFile" class="flex min-h-0 flex-1 flex-col border-t border-ui-border bg-ui-surface" data-sc-file-preview>
            <div class="flex shrink-0 items-center justify-between gap-2 border-b border-ui-border px-2.5 py-1 text-xs">
              <span class="min-w-0 truncate font-mono text-[11px]">{{ selectedFile.change.path }}</span>
              <UiButton variant="ghost" size="icon" class="!h-6 !w-6 shrink-0" :label="t('panel.closeDiff')" @click="clearSelectedFile">
                <X :size="13" :stroke-width="1.75" aria-hidden="true" />
              </UiButton>
            </div>
            <div class="min-h-0 flex-1 overflow-auto bg-ui-canvas">
              <GitDiffView
                :diff="selectedFileCard?.diff ?? null"
                :change="selectedFile?.change ?? null"
                :prepare="prepareDiff"
                :reset-key="selectedFileKey"
                :loading="selectedFileCard?.loading ?? false"
                :error="selectedFileCard?.error ?? null"
                :connected="connected && enabled"
              />
            </div>
          </div>
        </SplitterPanel>

        <SplitterResizeHandle
          id="sc-vertical-resize-handle"
          class="group relative h-1 shrink-0 cursor-row-resize bg-transparent outline-none focus-visible:bg-ui-accent/30 data-[state=drag]:bg-ui-accent/30"
          :aria-label="t('sourceControl.resizeCommitTree')"
        >
          <span class="pointer-events-none absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-ui-border ui-motion group-hover:bg-ui-accent/60 group-data-[state=drag]:bg-ui-accent" aria-hidden="true" />
        </SplitterResizeHandle>

        <SplitterPanel id="sc-graph-panel" :order="2" :default-size="44" :min-size="20" class="flex min-h-0 min-w-0 flex-col overflow-hidden">
          <CommitGraphView
            :session-id="sessionId"
            :repository-id="activeRepository.id"
            :commits="commits"
            :scope="logScope"
            :prepare="prepareDiff"
            :loading="logLoading"
            :loading-more="logLoadingMore"
            :has-more="logHasMore"
            :error="logError"
            :selected-oid="selectedCommitOid"
            :detail="commitDetail"
            :detail-loading="commitDetailLoading"
            :detail-error="commitDetailError"
            :selected-file-path="selectedCommitFile"
            :file-diff="commitFileDiff"
            :file-diff-loading="commitFileDiffLoading"
            :file-diff-error="commitFileDiffError"
            :connected="connected && enabled"
            @update:scope="logScope = $event"
            @refresh="loadLog(false)"
            @load-more="loadLog(true)"
            @select-commit="selectCommit"
            @select-file="selectCommitFile"
          />
        </SplitterPanel>
      </SplitterGroup>
    </div>

    <UiDialog
      v-slot="{ close }"
      :open="!!pendingTrust"
      class="w-[26rem]"
      :prevent-close="trusting"
      @update:open="onTrustOpenChange"
    >
      <div class="flex items-center gap-2">
        <ShieldCheck :size="18" :stroke-width="1.75" class="shrink-0 text-ui-accent" aria-hidden="true" />
        <DialogTitle class="ui-dialog-title">{{ t("sourceControl.trustDialogTitle") }}</DialogTitle>
      </div>
      <p class="m-0 mt-3 text-sm leading-relaxed text-ui-text-muted">
        {{ t("sourceControl.trustDialogBody", { name: workspaceLocation?.workspace.name ?? "" }) }}
      </p>
      <p v-if="trustError" role="alert" class="mb-0 mt-3 text-sm text-ui-danger">{{ trustError }}</p>
      <div class="ui-dialog-actions">
        <UiButton type="button" :disabled="trusting" @click="close">{{ t("catalog.cancel") }}</UiButton>
        <UiButton variant="primary" type="button" :loading="trusting" :disabled="trusting" data-sc-confirm-trust @click="confirmWorkspaceTrust">
          {{ t("sourceControl.trustAndContinue") }}
        </UiButton>
      </div>
    </UiDialog>

    <UiDialog
      v-if="confirmDialogOpen"
      ref="confirmDialog"
      v-slot="{ close }"
      class="w-[26rem]"
      @open-auto-focus="focusSafeCancel"
      @close="confirmDialogOpen = false; confirmTarget = undefined; pendingConfirmation = undefined"
    >
      <template v-if="confirmTarget">
        <div class="flex items-center gap-2">
          <Undo2 v-if="confirmTarget.kind === 'discard'" :size="18" :stroke-width="1.75" class="shrink-0 text-ui-danger" aria-hidden="true" />
          <AlertTriangle v-else :size="18" :stroke-width="1.75" class="shrink-0 text-ui-warning" aria-hidden="true" />
          <DialogTitle class="ui-dialog-title">
            {{ confirmTarget.kind === 'discard'
              ? t(confirmTarget.changeKind === 'untracked' ? 'sourceControl.discardUntrackedTitle' : 'sourceControl.discardDialogTitle')
              : t(`sourceControl.abortDialogTitle.${confirmTarget.operation}`) }}
          </DialogTitle>
        </div>
        <p class="m-0 mt-3 break-words text-sm leading-relaxed text-ui-text-muted">
          {{ confirmTarget.kind === 'discard'
            ? t(confirmTarget.changeKind === 'untracked' ? 'sourceControl.discardUntrackedBody' : 'sourceControl.discardDialogBody', { path: confirmTarget.path })
            : t(`sourceControl.abortDialogBody.${confirmTarget.operation}`) }}
        </p>
        <div class="ui-dialog-actions">
          <UiButton ref="confirmCancelButton" type="button" data-sc-cancel-confirm @click="close">{{ t("catalog.cancel") }}</UiButton>
          <UiButton
            variant="danger"
            type="button"
            :data-sc-confirm-discard="confirmTarget.kind === 'discard' ? '' : undefined"
            :data-sc-confirm-abort="confirmTarget.kind === 'abort' ? '' : undefined"
            @click="confirmDestructiveIntent"
          >
            {{ confirmTarget.kind === 'discard'
              ? t(confirmTarget.changeKind === 'untracked' ? 'sourceControl.deleteFileAction' : 'sourceControl.discardAction')
              : t(`sourceControl.abortOperation.${confirmTarget.operation}`) }}
          </UiButton>
        </div>
      </template>
    </UiDialog>
  </aside>
</template>
