<script setup lang="ts">
import { GitBranch, LoaderCircle, RefreshCw, ShieldCheck, X } from "@lucide/vue"
import { storeToRefs } from "pinia"
import { DialogTitle, SplitterGroup, SplitterPanel, SplitterResizeHandle } from "reka-ui"
import { computed, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import {
  GIT_WORKSPACE_UNTRUSTED_CODE,
  type GitCommitDetail,
  type GitCommitFileDiff,
  type GitCommitNode,
  type GitFileChange,
  type GitLogScope,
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
import CommitComposer from "./CommitComposer.vue"
import CommitGraphView from "./CommitGraphView.vue"
import WorkingTreeList from "./WorkingTreeList.vue"

const props = withDefaults(defineProps<{ windowed?: boolean; standalone?: boolean; active?: boolean }>(), { active: true })

const { t } = useI18n()
const worktree = useRouteWorktree()
const agents = useAgentSessionsStore()
const fleet = useFleetStore()
const layout = useLayoutStore()
const { compact } = storeToRefs(layout)

const sessionId = computed(() => worktree.value?.session.id ?? "")
const enabled = computed(() => Boolean(props.active && worktree.value?.machine.online && !unavailable.value))
const unavailable = computed(() => {
  const session = worktree.value && agents.sessions[worktree.value.session.id]
  const archiveState = session?.archiveState ?? worktree.value?.session.archiveState
  if (archiveState && archiveState !== "active") return t(archiveState === "archived" ? "agent.archived" : "agent.archiving")
  if (session && session.lifecycle !== "ready") return t(`agent.lifecycle.${session.lifecycle}`)
  return null
})

const workspaceLocation = computed(() => worktree.value?.workspace ? fleet.findWorkspace(worktree.value.workspace.id) : null)
const agentWorking = computed(() => Boolean(sessionId.value && agents.isWorking(sessionId.value)))

const { snapshot, loading, error, connected, cards, expand, collapse, refresh } = useSessionGit(
  sessionId,
  enabled,
  "uncommitted",
  { includeContext: true },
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
const stagedCount = computed(() => activeRepository.value?.changes.filter(item => item.kind === "staged").length ?? 0)
const unstagedCount = computed(() => activeRepository.value?.changes.filter(item => item.kind === "unstaged" || item.kind === "untracked").length ?? 0)

const commitMessage = ref("")
const stagingBusy = ref(false)
const committing = ref(false)
const pushing = ref(false)
const actionError = ref<string | null>(null)
const actionOutput = ref<string | null>(null)

const selectedFile = ref<{ repositoryId: string; change: GitFileChange } | null>(null)
const selectedFileKey = computed(() => selectedFile.value ? gitDiffCardKey(selectedFile.value.repositoryId, selectedFile.value.change.path, selectedFile.value.change.kind) : null)
const selectedFileCard = computed(() => selectedFileKey.value ? cards.value.get(selectedFileKey.value) ?? null : null)

watch([activeRepositoryId, sessionId], () => {
  clearSelectedFile()
  actionError.value = null
  actionOutput.value = null
})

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

async function runStage(paths?: string[], all = false): Promise<void> {
  const repo = activeRepository.value
  if (!repo || !sessionId.value || stagingBusy.value) return
  stagingBusy.value = true
  actionError.value = null
  try {
    await agents.gitStage({ sessionId: sessionId.value, repositoryId: repo.id, ...(all ? { all: true } : { paths }) })
    await refresh()
  } catch (reason) {
    actionError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    stagingBusy.value = false
  }
}

async function runUnstage(paths?: string[], all = false): Promise<void> {
  const repo = activeRepository.value
  if (!repo || !sessionId.value || stagingBusy.value) return
  stagingBusy.value = true
  actionError.value = null
  try {
    await agents.gitUnstage({ sessionId: sessionId.value, repositoryId: repo.id, ...(all ? { all: true } : { paths }) })
    await refresh()
  } catch (reason) {
    actionError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    stagingBusy.value = false
  }
}

type PendingTrustedAction =
  | { kind: "commit"; payload: { message: string; amend: boolean; stageAllIfEmpty: boolean; pushAfter: boolean } }
  | { kind: "push" }
  | { kind: "trust-only" }

const trustDialog = useTemplateRef<InstanceType<typeof UiDialog>>("trustDialog")
const trustDialogOpen = ref(false)
const trusting = ref(false)
const trustError = ref<string | null>(null)
const pendingAction = ref<PendingTrustedAction | null>(null)

function promptWorkspaceTrust(action: PendingTrustedAction): void {
  pendingAction.value = action
  trustError.value = null
  trustDialogOpen.value = true
}

async function confirmWorkspaceTrust(): Promise<void> {
  const ws = workspaceLocation.value?.workspace
  if (!ws || trusting.value) return
  trusting.value = true
  trustError.value = null
  try {
    await fleet.updateWorkspace(ws.id, ws.name, ws.directories.map(({ path }) => ({ path })), true)
    await refresh()
    const next = pendingAction.value
    pendingAction.value = null
    trustDialog.value?.close()
    if (next?.kind === "commit") await executeCommit(next.payload)
    else if (next?.kind === "push") await executePush()
  } catch (reason) {
    trustError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    trusting.value = false
  }
}

function isUntrustedError(reason: unknown): boolean {
  const text = reason instanceof Error ? reason.message : String(reason)
  return text.includes(GIT_WORKSPACE_UNTRUSTED_CODE)
}

async function handleCommit(payload: { message: string; amend: boolean; stageAllIfEmpty: boolean; pushAfter: boolean }): Promise<void> {
  if (!workspaceTrusted.value && workspaceLocation.value) {
    promptWorkspaceTrust({ kind: "commit", payload })
    return
  }
  await executeCommit(payload)
}

async function executeCommit(payload: { message: string; amend: boolean; stageAllIfEmpty: boolean; pushAfter: boolean }): Promise<void> {
  const repo = activeRepository.value
  if (!repo || !sessionId.value || committing.value) return
  committing.value = true
  actionError.value = null
  actionOutput.value = null
  try {
    if (payload.stageAllIfEmpty) {
      await agents.gitStage({ sessionId: sessionId.value, repositoryId: repo.id, all: true })
    }
    const result = await agents.gitCommit({
      sessionId: sessionId.value,
      repositoryId: repo.id,
      message: payload.message,
      ...(payload.amend ? { amend: true } : {}),
    })
    commitMessage.value = ""
    actionOutput.value = result.output ?? t("sourceControl.commitSuccess", { oid: result.oid.slice(0, 7) })
    clearSelectedFile()
    await refresh()
    await loadLog(false)
    if (payload.pushAfter) {
      committing.value = false
      await executePush()
    }
  } catch (reason) {
    if (isUntrustedError(reason) && workspaceLocation.value) {
      promptWorkspaceTrust({ kind: "commit", payload })
      return
    }
    actionError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    committing.value = false
  }
}

async function handlePush(): Promise<void> {
  if (!workspaceTrusted.value && workspaceLocation.value) {
    promptWorkspaceTrust({ kind: "push" })
    return
  }
  await executePush()
}

async function executePush(): Promise<void> {
  const repo = activeRepository.value
  if (!repo || !sessionId.value || pushing.value) return
  pushing.value = true
  actionError.value = null
  try {
    const result = await agents.gitPush({ sessionId: sessionId.value, repositoryId: repo.id })
    actionOutput.value = result.output ?? t("sourceControl.pushSuccess", { remote: result.remote, branch: result.branch })
    await refresh()
    await loadLog(false)
  } catch (reason) {
    if (isUntrustedError(reason) && workspaceLocation.value) {
      promptWorkspaceTrust({ kind: "push" })
      return
    }
    actionError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    pushing.value = false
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

async function refreshAll(): Promise<void> {
  await refresh()
  await loadLog(false)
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
    <div v-else-if="!enabled" class="flex min-h-0 flex-1 flex-col px-4 pt-2">
      <p class="m-0 text-[13px] text-ui-text-muted" role="status">{{ t("panel.gitUnavailable") }}</p>
    </div>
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
            v-model:message="commitMessage"
            :branch="activeRepository.branch"
            :upstream="activeRepository.upstream"
            :ahead="activeRepository.ahead"
            :behind="activeRepository.behind"
            :staged-count="stagedCount"
            :unstaged-count="unstagedCount"
            :operation-state="activeRepository.operationState"
            :agent-working="agentWorking"
            :workspace-trusted="workspaceTrusted"
            :has-workspace="Boolean(workspaceLocation)"
            :committing="committing"
            :pushing="pushing"
            :disabled="!connected || stagingBusy"
            :error="actionError ?? activeRepository.error ?? error"
            :output="actionOutput"
            @commit="handleCommit"
            @push="handlePush"
            @trust-workspace="promptWorkspaceTrust({ kind: 'trust-only' })"
          />

          <WorkingTreeList
            :repository-id="activeRepository.id"
            :changes="activeRepository.changes"
            :selected-key="selectedFileKey"
            :busy="stagingBusy || committing || pushing"
            :disabled="!connected"
            @stage="paths => runStage(paths)"
            @stage-all="runStage(undefined, true)"
            @unstage="paths => runUnstage(paths)"
            @unstage-all="runUnstage(undefined, true)"
            @select="toggleFilePreview"
          />

          <div v-if="selectedFile" class="flex max-h-56 shrink-0 flex-col border-t border-ui-border bg-ui-surface" data-sc-file-preview>
            <div class="flex shrink-0 items-center justify-between gap-2 border-b border-ui-border px-2.5 py-1 text-xs">
              <span class="min-w-0 truncate font-mono text-[11px]">{{ selectedFile.change.path }}</span>
              <UiButton variant="ghost" size="icon" class="!h-6 !w-6 shrink-0" :label="t('panel.closeDiff')" @click="clearSelectedFile">
                <X :size="13" :stroke-width="1.75" aria-hidden="true" />
              </UiButton>
            </div>
            <div class="min-h-0 flex-1 overflow-auto bg-ui-canvas">
              <GitDiffView
                :diff="selectedFileCard?.diff ?? null"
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
      v-if="trustDialogOpen"
      ref="trustDialog"
      v-slot="{ close }"
      class="w-[26rem]"
      :prevent-close="trusting"
      @close="trustDialogOpen = false; pendingAction = null"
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
  </aside>
</template>
