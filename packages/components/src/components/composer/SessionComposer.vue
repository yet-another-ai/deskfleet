<script setup lang="ts">
import { vSpring, vSpringHover } from "../../directives/spring.ts"
import { useDropZone } from "../../composables/useDropZone.ts"
import { useUiShell } from "../../core/container.ts"
import { useOptionalMachineClient, usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useScrollFade } from "../../composables/useScrollFade.ts"
import UiButton from "../common/UiButton.vue"
import UiDropdownMenu from "../common/UiDropdownMenu.vue"
import { UiMenuItem, UiMenuRadioGroup, UiMenuRadioItem } from "../common/ui-menu.ts"
import ConfirmDialog from "../common/ConfirmDialog.vue"
import PathPickerDialog from "../common/PathPickerDialog.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import { ArrowUp, ChevronDown, ChevronUp, CircleAlert, CircleDot, CornerDownRight, File, FileText, Folder, FolderOpen, GitBranch, GitPullRequest, HardDrive, Laptop, LoaderCircle, MessageCircle, MessageSquare, Mic, Monitor, Plus, RotateCw, Sparkles, Square, Unplug, Upload, X, Zap } from "@lucide/vue"
import { useConfirmDialog, useMediaQuery, useTextareaAutosize } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { computed, nextTick, onBeforeUnmount, reactive, ref, useId, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink } from "vue-router"
import type { AgentSessionContext } from "@deskfleet/protocol/agent"
import type { GitPreparationSnapshot } from "@deskfleet/protocol/git"
import { intlLocale, type AppLocale } from "@deskfleet/client/i18n"
import type { FileEntry } from "@deskfleet/client/files"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useFileTarget } from "../../composables/useFileTarget.ts"
import { hoveredCommentId, isCommentActive, locateCommentOrigin } from "../../composables/useInlineComments.ts"
import { useSessionGit } from "../../composables/useSessionGit.ts"
import {
  attachmentsFromFiles,
  cancelAttachmentUpload,
  countLines,
  createMachineFileAttachment,
  createPastedTextAttachment,
  getAttachmentUploadState,
  hasIncompleteAttachmentUploads,
  hasSubmittableText,
  retryAttachmentUpload,
  shouldFoldPastedText,
  syncAttachmentUploads,
  type ComposerAttachment,
} from "../../services/composer-attachments.ts"
import { fileSize } from "../../services/file-format.ts"
import { isImeKeyEvent } from "../../services/ime.ts"
import { githubItemDragType, githubReferenceLabel, readGithubItemDrag, withGithubReference } from "../../services/github-composer-reference.ts"
import { commandDraft, type ComposerMention } from "../../services/composer-mentions.ts"
import { previewKindFromMime, previewKindFromUri, type PreviewDescriptor } from "../../services/preview.ts"
import type { AgentConfiguration } from "@deskfleet/client/agent-configuration"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore, type SessionTarget } from "../../stores/fleet.ts"
import { useInlineCommentsStore } from "../../stores/inline-comments.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { focusPreview } from "../../stores/previews.ts"
import AgentConfigurationSelector from "./AgentConfigurationSelector.vue"
import AgentUsage from "./AgentUsage.vue"
import ComposerInlineComments from "./ComposerInlineComments.vue"
import SessionPreparation from "./SessionPreparation.vue"
import ComposerCompletions from "./ComposerCompletions.vue"
import { useComposerCompletions } from "./useComposerCompletions.ts"
import type { WorkspaceCommandMenu } from "../../composables/useWorkspaceCommands.ts"
import type { AgentUsage as AgentUsageUpdate } from "../../services/agent-usage.ts"
import { recordSentMessageOrigin } from "../../services/message-sent-transition.ts"
import { useDictationPreference } from "../../composables/useDictationPreference.ts"
import { useRunningSendBehavior } from "../../composables/useRunningSendBehavior.ts"
import { useComposerDictation } from "./useComposerDictation.ts"
import { isPrivateAgentWorkspace, useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"

const client = usePlatformClient()
const coarsePointer = useMediaQuery("(pointer: coarse)")
const machineClient = useOptionalMachineClient()
const uiShell = useUiShell()
const configurationLoading = ref(false)
const filePickerOpen = ref(false)
const props = defineProps<{
  location: SessionTarget | null
  /** A Team-hosted conversation accepts local content without a machine. */
  hosted?: { sessionId?: string }
  workspaceAgent?: WorkspaceCommandMenu
  submitBlocked?: boolean
  showTarget?: boolean
  disabled?: boolean
  submitting?: boolean
  /** A known Session can accept a prompt while its turn and settings are still loading. */
  backlogOnly?: boolean
  activeTurn?: boolean
  canSteer?: boolean
  coordinatorUsage?: { used: number; size?: number }
  usage?: AgentUsageUpdate
  /** Whether the active turn can be cancelled. */
  canCancel?: boolean
  cancelLabel?: string
  /** Machine / Session connection state shown on the bottom toolbar machine icon. */
  connectionStatus?: "connected" | "connecting" | "offline" | "error"
  /** Whether the connection error panel controlled by the machine status button is open. */
  connectionErrorOpen?: boolean
}>()
const draft = defineModel<string>({ default: "" })
const attachments = defineModel<ComposerAttachment[]>("attachments", { default: () => [] })
const mentions = defineModel<ComposerMention[]>("mentions", { default: () => [] })
/** The execution context a new Session will use; only offered with `showTarget`. */
const context = defineModel<AgentSessionContext>("context", { default: "directory" })
/** Absolute working directory for a new directory Session; omitted means the machine/workspace default. */
const cwd = defineModel<string | undefined>("cwd")
/** Optional isolated YOLO state for callers (e.g. BYOA Super Agent) that do not share `agents.draftYolo`. */
const draftYolo = defineModel<boolean | null>("draftYolo", { default: null })
/** The base branch for a new worktree Session; only offered when `showTarget` and `context === "worktree"`. */
const baseBranch = defineModel<string>("baseBranch")
const baseRevisions = defineModel<GitPreparationSnapshot["baseRevisions"]>("baseRevisions")
const preparing = ref(false)
const folderPickerOpen = ref(false)
const browseDirectories = machineClient && ((path?: string) => machineClient.filesystem.listDirectories(path))
const defaultWorkingDirectory = computed(() => props.location?.workspace?.directories[0]?.path)
const showWorkingDirectory = computed(() => !!props.showTarget && (!props.location?.workspace || context.value === "directory"))
function workingDirectoryBasename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "")
  const parts = trimmed.split(/[\\/]/u).filter(Boolean)
  return parts.at(-1) || trimmed || path
}
const workingDirectoryLabel = computed(() => {
  const path = cwd.value ?? defaultWorkingDirectory.value
  return path ? workingDirectoryBasename(path) : t("composer.workingDirectoryHome")
})
const workingDirectoryTitle = computed(() => cwd.value ?? defaultWorkingDirectory.value ?? t("composer.workingDirectoryHomeHint"))
function openWorkingDirectoryPicker(): void {
  if (!props.location || preparing.value || props.submitting || props.disabled) return
  folderPickerOpen.value = true
}
function onWorkingDirectorySelected(path: string): void {
  folderPickerOpen.value = false
  const trimmed = path.trim()
  if (!trimmed) return
  cwd.value = trimmed === defaultWorkingDirectory.value ? undefined : trimmed
}
function clearWorkingDirectory(): void {
  cwd.value = undefined
}
watch([
  () => props.location?.machine.id,
  () => props.location?.workspace?.id,
  context,
], () => {
  folderPickerOpen.value = false
  cwd.value = undefined
})
watch(showWorkingDirectory, visible => {
  if (!visible) {
    folderPickerOpen.value = false
    cwd.value = undefined
  }
})
const preparedBranches = ref<string[]>([])
const preparationButton = useTemplateRef<InstanceType<typeof SessionPreparation>>("preparationButton")
const branchLabel = computed(() => preparedBranches.value.length
  ? t("composer.prepare.base", { branches: preparedBranches.value.join(", ") }) : baseBranch.value)
const emit = defineEmits<{ submit: [delivery: "backlog" | "steer"]; cancel: []; selectMachine: [machineId: string]; selectWorkspace: [workspaceId: string | null]; toggleConnectionError: [] }>()
const { t, locale } = useI18n()
const account = useAccountSession()
const agents = machineClient && useAgentSessionsStore()
const fleet = machineClient && useFleetStore()
const layout = useLayoutStore()
const availableMachines = computed(() => {
  const current = props.location?.machine
  const list = (account?.machines.value.length ? account.machines.value : fleet?.machines ?? []).map(machine => ({
    id: machine.id,
    name: machine.name,
    online: machine.online,
    local: "local" in machine ? machine.local : (machine.id === account?.localMachineId.value || (machine.id === current?.id && current.local)),
  }))
  if (!current) return list
  return list.some(item => item.id === current.id)
    ? list
    : [{ id: current.id, name: current.name, online: current.online, local: current.local }, ...list]
})
function selectMachine(machineId: unknown): void {
  if (typeof machineId !== "string" || !machineId || machineId === props.location?.machine.id) return
  account?.selectMachine(machineId)
  emit("selectMachine", machineId)
}
const workspaceMode = useWorkspaceAgentMode()
const availableWorkspaces = computed(() => {
  const workspace = props.location?.workspace
  const raw = props.location?.machine.workspaces.length
    ? props.location.machine.workspaces
    : fleet?.machines.find(machine => machine.id === props.location?.machine.id)?.workspaces ?? []
  const workspaces = workspaceMode.value ? raw.filter(item => !isPrivateAgentWorkspace(item)) : raw
  if (!workspace) return workspaces
  return workspaces.some(item => item.id === workspace.id) ? workspaces : [workspace, ...workspaces]
})
const noWorkspaceValue = "__none__"
function selectWorkspace(workspaceId: unknown): void {
  if (typeof workspaceId !== "string" || !workspaceId) return
  const next = workspaceId === noWorkspaceValue ? null : workspaceId
  if (next === (props.location?.workspace?.id ?? null)) return
  fleet?.targetWorkspace(next)
  emit("selectWorkspace", next)
}
const textarea = useTemplateRef<HTMLTextAreaElement>("textarea")
const machineStatusButton = useTemplateRef<HTMLButtonElement>("machineStatusButton")
const machineStatus = computed<"connected" | "connecting" | "offline" | "error">(() => {
  if (props.connectionStatus) return props.connectionStatus
  if (props.location?.machine.online === false) return "offline"
  return "connected"
})
const machineLastSeen = computed(() => {
  const raw = props.location?.machine.lastSeen ?? account?.machines.value.find(item => item.id === props.location?.machine.id)?.lastSeenAt
  if (!raw) return undefined
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return undefined
  const time = new Intl.DateTimeFormat(intlLocale(locale.value as AppLocale), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date)
  return t("machine.lastSeen", { time })
})
const machineTitle = computed(() => {
  if (machineStatus.value === "error") return t("agent.disconnected")
  if (machineStatus.value === "offline") return machineLastSeen.value ?? t("machine.offline")
  if (machineStatus.value === "connecting") return t("agent.connecting")
  return props.location?.machine.local ? t("machine.local") : undefined
})
const configurationSelector = useTemplateRef<InstanceType<typeof AgentConfigurationSelector>>("configurationSelector")
const configuration = ref<AgentConfiguration | null>(null)
const sessionId = computed(() => props.location?.session?.id)
const activeSessionId = computed(() => sessionId.value ?? props.hosted?.sessionId)
const inlineComments = getActivePinia() ? useInlineCommentsStore() : undefined
const pendingCommentThreads = computed(() => activeSessionId.value && inlineComments ? inlineComments.pendingThreads(activeSessionId.value) : [])
const canCompose = computed(() => !!(props.location || props.hosted))
const draftScope = computed(() => JSON.stringify([
  account?.account?.value.serverUrl, account?.account?.value.user?.id, account?.teamId?.value,
  ...(props.hosted ? ["hosted", props.hosted.sessionId] : ["machine", account?.machineId?.value,
    props.location?.machine.id, props.location?.workspace?.id, sessionId.value, props.workspaceAgent?.key]),
]))
const dictation = reactive(useComposerDictation({
  api: client.speech,
  enabled: useDictationPreference(),
  locale: () => locale.value === "zh-cmn-Hans-CN" ? "zh-Hans-CN" : locale.value,
  scope: () => draftScope.value,
  disabled: () => !!(props.disabled || props.submitting || !canCompose.value),
  draft, mentions, textarea,
}))
const dictationLabel = computed(() => t(dictation.error ? `dictation.errors.${dictation.error}` : dictation.active ? "dictation.stop" : "dictation.start"))
const yoloEnabled = computed(() => sessionId.value ? !!agents?.sessions[sessionId.value]?.yolo : (draftYolo.value ?? agents?.draftYolo ?? false))
const yoloConfirmation = useConfirmDialog()
const { isRevealed: confirmingYolo } = yoloConfirmation
const settingsDisabled = computed(() => props.disabled || props.submitting || props.backlogOnly)
watch([
  () => props.location?.machine.id,
  () => props.location?.workspace?.id,
  sessionId,
  () => props.disabled,
  () => props.submitting,
  () => props.backlogOnly,
], () => yoloConfirmation.cancel())
async function toggleYolo(): Promise<void> {
  if (!agents || !props.location || settingsDisabled.value || confirmingYolo.value) return
  const id = sessionId.value
  const next = !yoloEnabled.value
  if (next && (await yoloConfirmation.reveal()).isCanceled) return
  if (!id) {
    if (draftYolo.value !== null) draftYolo.value = next
    else agents.draftYolo = next
  } else await agents.setYolo(id, next)
}
const completionId = useId()
const completion = reactive(useComposerCompletions({
  agents, draft, mentions, textarea, location: () => props.location,
  disabled: () => !!(props.hosted || props.disabled || props.submitting),
  configuration: computed(() => props.workspaceAgent ? props.workspaceAgent.configuration : configuration.value),
  workspace: () => props.workspaceAgent,
  discover: () => props.workspaceAgent?.discover() ?? configurationSelector.value?.discover?.() ?? Promise.resolve(),
}))
const fileInput = useTemplateRef<HTMLInputElement>("fileInput")
const dropZoneRef = useTemplateRef<HTMLElement>("dropZoneRef")
useTextareaAutosize({ element: textarea, input: draft })
const { fadeStyle: textareaFadeStyle } = useScrollFade(textarea, { size: "sm" })
const fileTarget = useFileTarget(() => props.location?.machine.id)
const filesApi = computed(() => client.files)
const readingFiles = ref(0)
const fileReadError = ref("")
let fileGeneration = 0
let fileQueue = Promise.resolve()
watch(draftScope, () => {
  fileGeneration++
  fileQueue = Promise.resolve()
  readingFiles.value = 0
  fileReadError.value = ""
}, { flush: "sync" })
const preparingAttachments = computed(() => !!readingFiles.value || !!fileReadError.value || (!props.hosted && hasIncompleteAttachmentUploads(attachments.value, fileTarget.value)))
const initialPickerPath = computed(() => props.location?.worktree?.directories[0]?.path ?? props.location?.workspace?.directories[0]?.path)
const empty = computed(() => !hasSubmittableText(draft.value, attachments.value) && !pendingCommentThreads.value.length)
const commandInput = computed(() => commandDraft(draft.value) || mentions.value.some(mention => mention.reference.kind === "skill" && mention.reference.invocation.startsWith("/")))
const runningSendBehavior = useRunningSendBehavior()
const steerOnSend = computed(() => !!(!props.hosted && !props.backlogOnly && props.activeTurn && props.canSteer && !commandInput.value && runningSendBehavior.value === "steer"))
const sendLabel = computed(() => t(steerOnSend.value ? "agent.steer" : props.activeTurn && !props.hosted ? "agent.addToBacklog" : "composer.send"))
const placeholder = computed(() => t(props.workspaceAgent ? "superAgent.placeholder" : !props.activeTurn || props.hosted ? "composer.placeholder" : steerOnSend.value ? "agent.steerHint" : "agent.backlogHint"))
const git = machineClient && useSessionGit(
  () => props.location?.session?.id ?? "",
  () => !props.showTarget && !!props.location?.worktree && !!props.location.machine.online
    && (!props.location.session?.archiveState || props.location.session.archiveState === "active"),
)
const checkout = computed(() => git?.snapshot.value?.repositories.find(repository => !repository.error))
const checkoutLabel = computed(() => checkout.value
  ? checkout.value.branch ?? `${t("panel.detachedHead")}${checkout.value.head ? ` · ${checkout.value.head.slice(0, 8)}` : ""}`
  : t(props.location?.session?.context === "directory" ? "session.directory" : "session.worktree"))
const changes = computed(() => (checkout.value?.changes ?? []).reduce((total, change) => ({ additions: total.additions + (change.additions ?? 0), deletions: total.deletions + (change.deletions ?? 0) }), { additions: 0, deletions: 0 }))
const availableBranches = ref<string[]>([])
let branchProbeGeneration = 0
watch([
  () => props.showTarget,
  () => props.location?.workspace?.id,
  () => props.location?.machine.online,
  () => props.location?.machine.id,
  () => JSON.stringify(props.location?.workspace?.directories.map(directory => directory.path)),
], async ([showTarget, workspaceId, online, machineId, directories], previous) => {
  const token = ++branchProbeGeneration
  if (workspaceId !== previous?.[1] || machineId !== previous?.[3] || directories !== previous?.[4]) {
    availableBranches.value = []
    baseBranch.value = undefined
  }
  if (!showTarget || !workspaceId || !online || !agents) {
    if (!showTarget || !workspaceId) {
      availableBranches.value = []
      baseBranch.value = undefined
    }
    return
  }
  try {
    const snapshot = await agents.gitBranches(workspaceId)
    if (token !== branchProbeGeneration) return
    const branches = snapshot?.branches ?? []
    availableBranches.value = branches
    if (!branches.length) {
      baseBranch.value = undefined
    } else if (!baseBranch.value || !branches.includes(baseBranch.value)) {
      baseBranch.value = (snapshot?.currentBranch && branches.includes(snapshot.currentBranch)) ? snapshot.currentBranch : branches[0]
    }
  } catch {
    if (token !== branchProbeGeneration) return
    availableBranches.value = []
    baseBranch.value = undefined
  }
}, { immediate: true })
const isGithubDrag = (transfer: DataTransfer) => !props.hosted && transfer.types.includes(githubItemDragType)
const { isOverDropZone } = useDropZone(dropZoneRef, {
  disabled: () => !!(props.disabled || props.submitting),
  accept: transfer => isGithubDrag(transfer) || transfer.types.includes("Files"),
  onDrop: transfer => {
    if (isGithubDrag(transfer)) {
      const identity = fleet?.catalogIdentity
      const workspaceId = props.location?.workspace?.id
      if (!identity || !workspaceId) return
      const item = readGithubItemDrag(transfer, { ...identity, workspaceId })
      if (item) attachments.value = withGithubReference(attachments.value, item)
    } else if (transfer.files.length) void addFiles(transfer.files)
  },
})

const attachmentPreviewUrls = reactive(new Map<string, string>())

function setAttachmentPreviewUrl(id: string, data: Uint8Array, type = ""): void {
  const previous = attachmentPreviewUrls.get(id)
  if (previous) URL.revokeObjectURL(previous)
  const view = new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength)
  attachmentPreviewUrls.set(id, URL.createObjectURL(new Blob([view], { type })))
}

function removeAttachmentPreviewUrl(id: string): void {
  const url = attachmentPreviewUrls.get(id)
  if (url) URL.revokeObjectURL(url)
  attachmentPreviewUrls.delete(id)
}

watch(attachments, items => {
  const currentIds = new Set(items.map(item => item.id))
  for (const [id] of attachmentPreviewUrls) if (!currentIds.has(id)) removeAttachmentPreviewUrl(id)
  for (const item of items) {
    if (item.kind !== "local_file" || attachmentPreviewUrls.has(item.id)) continue
    const kind = previewKindFromUri(item.name, item.mimeType, uiShell)
    if (kind) setAttachmentPreviewUrl(item.id, item.bytes, item.mimeType)
  }
}, { immediate: true })

function itemPreview(item: ComposerAttachment): PreviewDescriptor | undefined {
  if (item.kind === "pasted_text" || item.kind === "github") return undefined
  if (item.kind === "stored_workspace") {
    if (!item.previewDataUrl) return undefined
    const dataMime = item.previewDataUrl.match(/^data:([^;,]+)[;,]/iu)?.[1]
    return {
      kind: "image",
      content: item.previewDataUrl,
      title: item.name,
      ...(dataMime ? { mimeType: dataMime } : item.attachmentType === "image" ? { mimeType: item.name } : {}),
      source: { sessionId: props.location?.session?.id, itemId: item.id },
    }
  }
  const content = item.kind === "image"
    ? `data:${item.mimeType};base64,${item.data}`
    : attachmentPreviewUrls.get(item.id) ?? (item.kind === "machine_file" ? item.uri : undefined)
  const kind = item.kind === "image" ? "image" : previewKindFromUri(item.name, item.kind === "local_file" ? item.mimeType : undefined, uiShell)
  if (!content || !kind) return undefined
  return {
    kind,
    content,
    title: item.name,
    ...(item.kind !== "machine_file" && item.mimeType ? { mimeType: item.mimeType } : {}),
    source: { sessionId: props.location?.session?.id, itemId: item.id },
  }
}

function itemThumbnailSrc(item: ComposerAttachment): string | undefined {
  if (item.kind === "pasted_text" && item.previewImage) return `data:${item.previewImage.mimeType};base64,${item.previewImage.data}`
  const preview = itemPreview(item)
  if (preview?.kind === "image") return preview.content
  return undefined
}

async function addFiles(files: Iterable<File>): Promise<void> {
  if (props.hosted && (props.disabled || props.submitting)) return
  const generation = fileGeneration
  const batch = Array.from(files)
  readingFiles.value++
  fileReadError.value = ""
  // Preserve pick order within one draft without holding up its replacement.
  fileQueue = fileQueue.then(async () => {
    if (generation !== fileGeneration) return
    try {
      const added = await attachmentsFromFiles(batch, () => generation === fileGeneration)
      if (generation === fileGeneration && added.length) attachments.value = [...attachments.value, ...added]
    } catch (reason) {
      if (generation === fileGeneration) fileReadError.value = reason instanceof Error ? reason.message : t("composer.uploadFailed")
    } finally {
      if (generation === fileGeneration) readingFiles.value--
    }
  })
  await fileQueue
}
async function onFilesPicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  if (input.files?.length) await addFiles(Array.from(input.files))
  input.value = ""
}
function onMachineFilesSelected(entries: FileEntry[]): void {
  filePickerOpen.value = false
  if (!entries.length) return
  const added = entries.map(entry => createMachineFileAttachment(entry))
  attachments.value = [...attachments.value, ...added]
  for (const item of added) {
    if (item.kind === "machine_file" && previewKindFromUri(item.name) === "image" && filesApi.value && fileTarget.value) {
      void filesApi.value.readResource({ target: fileTarget.value, sessionId: props.location?.session?.id ?? "", uri: item.path })
        .then(res => {
          if (previewKindFromMime(res.mimeType) === "image") setAttachmentPreviewUrl(item.id, res.data, res.mimeType)
        })
        .catch(() => {})
    }
  }
}
watch([attachments, fileTarget, sessionId, filesApi, () => props.location?.machine.online, () => !!props.hosted, () => props.submitBlocked], ([items, target, currentSessionId, api, online, hosted, blocked]) => {
  if (online === false || hosted || blocked) return
  syncAttachmentUploads({ attachments: items, target, sessionId: currentSessionId, filesApi: api })
}, { immediate: true })

function attachmentUpload(item: ComposerAttachment) {
  return props.hosted ? undefined : getAttachmentUploadState(item, fileTarget.value)
}

function retryUpload(item: ComposerAttachment): void {
  if (item.kind !== "local_file") return
  retryAttachmentUpload({ item, target: fileTarget.value, sessionId: sessionId.value, filesApi: filesApi.value })
}

const expandedIds = reactive(new Set<string>())
const toggleExpanded = (id: string) => { if (!expandedIds.delete(id)) expandedIds.add(id) }
const isCommentChip = (item: ComposerAttachment) => item.kind === "pasted_text" && Boolean(item.comment)
const regionBadgeIndex = (item: ComposerAttachment) =>
  item.kind === "pasted_text" && item.comment?.kind === "region"
    ? attachments.value.filter(a => a.kind === "pasted_text" && a.comment?.kind === "region" && a.comment.targetKey === item.comment!.targetKey).findIndex(a => a.id === item.id) + 1
    : 0
function removeAttachment(id: string): void {
  if (hoveredCommentId.value === id) hoveredCommentId.value = null
  expandedIds.delete(id)
  cancelAttachmentUpload(id)
  removeAttachmentPreviewUrl(id)
  attachments.value = attachments.value.filter(item => item.id !== id)
}
function attachmentLabel(item: ComposerAttachment): string {
  if (item.kind === "github") return githubReferenceLabel(item.item)
  if (item.kind === "stored_workspace") {
    return item.attachmentType === "image"
      ? t("agent.image")
      : item.attachmentType === "resource" && item.name === "text/plain"
        ? t("composer.pastedText")
        : item.name
  }
  return item.kind === "pasted_text" ? (item.label ?? t("composer.pastedText")) : item.name
}
function previewAttachment(item: ComposerAttachment): void {
  if (locateCommentOrigin(sessionId.value ?? props.hosted?.sessionId, item, layout)) return
  const preview = itemPreview(item)
  if (preview) void focusPreview(preview)
}
function replaceDraftSelection(inserted: string): void {
  const input = textarea.value
  const start = input?.selectionStart ?? draft.value.length
  const end = input?.selectionEnd ?? start
  draft.value = draft.value.slice(0, start) + inserted + draft.value.slice(end)
  void nextTick(() => {
    const caret = start + inserted.length
    input?.focus()
    input?.setSelectionRange(caret, caret)
  })
}
function unfoldPastedText(item: ComposerAttachment): void {
  if (item.kind !== "pasted_text" || item.comment) return
  replaceDraftSelection(item.text)
  removeAttachment(item.id)
}
function updatePastedText(item: ComposerAttachment, text: string): void {
  if (item.kind !== "pasted_text") return
  attachments.value = attachments.value.map(entry => entry.id === item.id && entry.kind === "pasted_text"
    ? { ...entry, text, lines: countLines(text) }
    : entry)
}
function looksLikeClipboardFileCaption(text: string, files: File[]): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\t")) return false
  if (/^(https?:|file:|data:|\/\/|[a-zA-Z]:[\\/]|\/|\.{0,2}\/)/i.test(trimmed)) return true
  // Finder/Photos and file managers often put the filename beside the payload.
  return files.some(file => file.name === trimmed || trimmed.endsWith(`/${file.name}`) || trimmed.endsWith(`\\${file.name}`))
}
function looksLikeSpreadsheetHtml(html: string): boolean {
  return /<table\b/i.test(html)
    || /schemas-microsoft-com:office:(?:excel|spreadsheet)/i.test(html)
    || /content="(?:Excel\.Sheet|Numbers|WPS)/i.test(html)
}
function prefersClipboardTextOverFiles(text: string, files: File[], html = ""): boolean {
  // Spreadsheet apps put cell text (including a single cell) and a bitmap together.
  // Prefer that text when the clipboard looks tabular; keep short captions with files.
  if (!text.trim()) return false
  if (looksLikeSpreadsheetHtml(html)) return true
  if (looksLikeClipboardFileCaption(text, files)) return false
  return text.includes("\n") || text.includes("\t") || shouldFoldPastedText(text)
}
function onPaste(event: ClipboardEvent): void {
  if (props.disabled || props.submitting) return
  const text = typeof event.clipboardData?.getData === "function" ? event.clipboardData.getData("text/plain") : ""
  const html = typeof event.clipboardData?.getData === "function" ? event.clipboardData.getData("text/html") : ""
  const files = event.clipboardData?.files
  const fileList = files && files.length > 0 ? Array.from(files) : []
  if (text && (!fileList.length || prefersClipboardTextOverFiles(text, fileList, html))) {
    if (!fileList.length && !shouldFoldPastedText(text)) return
    event.preventDefault()
    if (shouldFoldPastedText(text)) {
      const input = textarea.value
      const start = input?.selectionStart ?? draft.value.length
      const end = input?.selectionEnd ?? start
      if (start !== end) draft.value = draft.value.slice(0, start) + draft.value.slice(end)
      attachments.value = [...attachments.value, createPastedTextAttachment(text)]
    } else {
      replaceDraftSelection(text)
    }
    return
  }
  if (fileList.length) {
    event.preventDefault()
    void addFiles(fileList)
  }
}
function usesSoftKeyboard(): boolean {
  if (client.mobile || coarsePointer.value) return true
  if ((navigator.maxTouchPoints ?? 0) <= 0) return false
  const viewport = window.visualViewport
  return !!viewport && window.innerHeight - viewport.height > 120
}
const submitInFlight = ref(false)
async function submit(): Promise<void> {
  if (submitInFlight.value || props.disabled || props.submitting || preparing.value || configurationLoading.value || preparingAttachments.value || props.submitBlocked || !canCompose.value) return
  submitInFlight.value = true
  try {
    if (dictation.active) {
      const outcome = await dictation.stop()
      if (outcome === "cancelled") return
    }
    if (empty.value) return
    recordSentMessageOrigin(dropZoneRef.value)
    emit("submit", steerOnSend.value ? "steer" : "backlog")
  } finally {
    submitInFlight.value = false
  }
}
function keydown(event: KeyboardEvent): void {
  // WebKit can deliver compositionend before the IME's confirming Enter/Escape.
  if (isImeKeyEvent(event) || completion.composing) return
  if (event.key === "Escape" && dictation.active) { event.preventDefault(); dictation.cancel(); return }
  if (completion.keydown(event)) return
  if (event.key !== "Enter" || event.shiftKey) return
  const chord = event.metaKey || event.ctrlKey
  // Soft keyboards insert a newline on Return; hardware keyboards (including
  // iPad + keyboard and Capacitor tablets) submit with Cmd/Ctrl+Enter.
  if (usesSoftKeyboard()) {
    if (!chord) return
    event.preventDefault()
    void submit()
    return
  }
  event.preventDefault()
  void submit()
}

defineExpose({
  focus: (moveToEnd = false) => {
    const el = textarea.value
    if (!el) return
    el.focus()
    if (moveToEnd) el.setSelectionRange(el.value.length, el.value.length)
  },
  focusMachineStatus: () => { machineStatusButton.value?.focus() },
})

onBeforeUnmount(() => {
  fileGeneration++
  yoloConfirmation.cancel()
  for (const [id] of attachmentPreviewUrls) removeAttachmentPreviewUrl(id)
})
</script>

<template>
  <div class="@container/session-composer mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2 px-6 pb-[calc(1.25rem+var(--safe-area-bottom,0px))]">
    <div v-if="location" class="flex min-h-9 min-w-0 items-center gap-2.5 squircle-xl border border-ui-border bg-ui-surface px-3 py-0.5 text-[13px] text-ui-text-muted @max-[36rem]/session-composer:h-auto @max-[36rem]/session-composer:min-h-9 @max-[36rem]/session-composer:flex-wrap @max-[36rem]/session-composer:gap-y-1 @max-[36rem]/session-composer:py-1 @max-[36rem]/session-composer:[&>[aria-hidden=true]]:hidden @max-[36rem]/session-composer:[&>:is([data-composer-context],[data-composer-branch])]:max-w-full @max-[36rem]/session-composer:[&>:is([data-composer-context],[data-composer-branch])]:shrink-0" role="group" :aria-label="t('composer.context')">
      <UiDropdownMenu v-if="showTarget" :label="t('composer.machineChoice', { machine: location.machine.name })" :menu-label="t('composer.machine')"
        :title="machineTitle" :disabled="preparing || submitting" side="top" menu-class="max-h-64 w-64" scrollable
        trigger-class="-mx-1 inline-flex min-h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-ui-text ui-motion hover:bg-ui-hover"
        :trigger-attrs="{ 'data-composer-context': '', 'data-composer-machine': '', 'data-composer-machine-status': machineStatus }"
      >
        <template #trigger>
          <CircleAlert v-if="machineStatus === 'error'" :size="15" :stroke-width="2" class="shrink-0 text-ui-danger" aria-hidden="true" />
          <Unplug v-else-if="machineStatus === 'offline'" :size="15" :stroke-width="1.75" class="shrink-0 text-ui-warning" aria-hidden="true" />
          <LoaderCircle v-else-if="machineStatus === 'connecting'" :size="15" :stroke-width="2" class="shrink-0 animate-spin text-ui-text-muted" aria-hidden="true" />
          <component v-else :is="location.machine.local ? Laptop : Monitor" :size="15" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" /><span class="truncate">{{ location.machine.name }}</span><span v-if="location.machine.local" class="sr-only">{{ t("machine.local") }}</span><ChevronDown :size="14" :stroke-width="2" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
        </template>
        <UiMenuRadioGroup :model-value="location.machine.id">
          <UiMenuRadioItem v-for="machine in availableMachines" :key="machine.id" :value="machine.id" :icon="machine.local ? Laptop : Monitor" @select="selectMachine(machine.id)">
            {{ machine.name }}
            <template v-if="!machine.online" #trailing>
              <Unplug :size="14" :stroke-width="1.75" class="shrink-0 text-ui-warning" :title="t('machine.offline')" aria-hidden="true" /><span class="sr-only"> {{ t("machine.offline") }}</span>
            </template>
          </UiMenuRadioItem>
        </UiMenuRadioGroup>
      </UiDropdownMenu>
      <button
        v-else-if="machineStatus === 'error'"
        ref="machineStatusButton"
        type="button"
        class="-mx-1.5 inline-flex min-h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-ui-text-muted outline-offset-2 ui-motion hover:bg-ui-hover hover:text-ui-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-ui-accent"
        :class="connectionErrorOpen && 'bg-ui-danger/10 text-ui-danger hover:bg-ui-danger/15 hover:text-ui-danger'"
        :title="machineTitle"
        :aria-label="t('composer.machineConnectionError', { machine: location.machine.name })"
        :aria-expanded="!!connectionErrorOpen"
        data-composer-context
        data-composer-machine-status="error"
        @click="emit('toggleConnectionError')"
      >
        <CircleAlert :size="15" :stroke-width="2" class="shrink-0 text-ui-danger" aria-hidden="true" />
        <span class="truncate">{{ location.machine.name }}</span>
      </button>
      <span
        v-else
        class="inline-flex min-w-0 items-center gap-1.5"
        :title="machineTitle"
        data-composer-context
        :data-composer-machine-status="machineStatus"
      >
        <Unplug v-if="machineStatus === 'offline'" :size="15" :stroke-width="1.75" class="shrink-0 text-ui-warning" aria-hidden="true" />
        <LoaderCircle v-else-if="machineStatus === 'connecting'" :size="15" :stroke-width="2" class="shrink-0 animate-spin text-ui-text-muted" aria-hidden="true" />
        <component v-else :is="location.machine.local ? Laptop : Monitor" :size="15" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
        <span class="truncate">{{ location.machine.name }}</span>
      </span>
      <template v-if="showTarget ? location.workspace || availableWorkspaces.length : location.workspace">
        <span class="h-4 w-px shrink-0 bg-ui-border" aria-hidden="true" />
        <UiDropdownMenu v-if="showTarget" :label="t('composer.workspaceChoice', { workspace: location.workspace?.name ?? t('composer.noWorkspace') })" :menu-label="t('composer.workspace')"
          :disabled="preparing || submitting" side="top" menu-class="max-h-64 w-64" scrollable
          trigger-class="-mx-1 inline-flex min-h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-ui-text ui-motion hover:bg-ui-hover"
          :trigger-attrs="{ 'data-composer-context': '', 'data-composer-workspace': '' }"
        >
          <template #trigger>
            <component :is="location.workspace ? Folder : MessageCircle" :size="15" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" /><span class="truncate">{{ location.workspace?.name ?? t("composer.noWorkspace") }}</span><ChevronDown :size="14" :stroke-width="2" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          </template>
          <UiMenuRadioGroup :model-value="location.workspace?.id ?? noWorkspaceValue">
            <UiMenuRadioItem v-for="workspace in availableWorkspaces" :key="workspace.id" :value="workspace.id" :icon="Folder" @select="selectWorkspace(workspace.id)">{{ workspace.name }}</UiMenuRadioItem>
            <UiMenuRadioItem :value="noWorkspaceValue" :icon="MessageCircle" @select="selectWorkspace(noWorkspaceValue)">{{ t("composer.noWorkspace") }}</UiMenuRadioItem>
          </UiMenuRadioGroup>
        </UiDropdownMenu>
        <span v-else-if="location.workspace" class="inline-flex min-w-0 items-center gap-1.5" data-composer-context><Folder :size="15" :stroke-width="1.75" class="shrink-0" aria-hidden="true" /><span class="truncate">{{ location.workspace.name }}</span></span>
      </template>
      <template v-if="showTarget && location.workspace">
        <span class="h-4 w-px shrink-0 bg-ui-border" aria-hidden="true" />
        <label class="inline-flex shrink-0 cursor-pointer select-none items-center gap-1.5 text-ui-text" :title="t(`composer.contextHint.${context}`)" data-composer-context>
          <UiCheckbox :model-value="context === 'worktree'" :disabled="preparing || submitting" :aria-label="t('composer.contextOption.worktree')" @update:model-value="context = $event ? 'worktree' : 'directory'" />
          <span class="truncate">{{ t("composer.contextOption.worktree") }}</span>
        </label>
        <template v-if="context === 'worktree' && branchLabel && (availableBranches.length || preparedBranches.length)">
          <span class="h-4 w-px shrink-0 bg-ui-border" aria-hidden="true" />
          <UiDropdownMenu :label="t('composer.baseBranchChoice', { branch: branchLabel })" :menu-label="t('composer.baseBranch')" :disabled="preparing || submitting" side="top" menu-class="max-h-64 w-64" scrollable
            trigger-class="-mx-1 inline-flex min-h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-ui-text ui-motion hover:bg-ui-hover" :trigger-attrs="{ 'data-composer-branch': '' }"
          >
            <template #trigger>
              <GitBranch :size="15" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" /><span class="truncate">{{ branchLabel }}</span><ChevronDown :size="14" :stroke-width="2" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
            </template>
            <UiMenuRadioGroup :model-value="baseBranch">
              <UiMenuRadioItem v-for="branch in availableBranches" :key="branch" :value="branch" :icon="GitBranch" :hide-check="preparedBranches.length > 0" @select="baseBranch = branch; preparationButton?.reset()">{{ branch }}</UiMenuRadioItem>
            </UiMenuRadioGroup>
          </UiDropdownMenu>
        </template>
      </template>
      <template v-if="showWorkingDirectory">
        <span class="h-4 w-px shrink-0 bg-ui-border" aria-hidden="true" />
        <button
          type="button"
          class="-mx-1 inline-flex min-h-7 min-w-0 max-w-[12rem] cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-ui-text ui-motion hover:bg-ui-hover disabled:cursor-default disabled:opacity-50"
          :disabled="preparing || submitting || disabled"
          :title="workingDirectoryTitle"
          :aria-label="t('composer.workingDirectoryChoice', { path: workingDirectoryTitle })"
          data-composer-context
          data-composer-cwd
          @click="openWorkingDirectoryPicker"
        >
          <FolderOpen :size="15" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <span class="truncate">{{ workingDirectoryLabel }}</span>
        </button>
        <button
          v-if="cwd"
          type="button"
          class="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text disabled:cursor-default disabled:opacity-50"
          :disabled="preparing || submitting || disabled"
          :aria-label="t('composer.workingDirectoryClear')"
          data-composer-cwd-clear
          @click="clearWorkingDirectory"
        >
          <X :size="14" :stroke-width="2" aria-hidden="true" />
        </button>
      </template>
      <template v-else-if="location.worktree">
        <RouterLink :to="{ name: 'worktree', params: { worktreeId: location.worktree.id } }" class="inline-flex min-h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-ui-text-muted ui-motion hover:bg-ui-hover" :title="checkoutLabel" data-composer-context>
          <FolderOpen v-if="location.session?.context === 'directory'" :size="15" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <GitBranch v-else :size="15" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <span class="truncate">{{ checkoutLabel }}</span>
        </RouterLink>
      </template>
      <SessionPreparation v-if="showTarget && location.workspace" ref="preparationButton" v-model:base-revisions="baseRevisions" v-model:branches="preparedBranches" :location="location" :context="context" :disabled="submitting" @busy="preparing = $event" />
      <button v-if="changes.additions || changes.deletions" type="button" class="ml-auto shrink-0 cursor-pointer rounded-md bg-ui-badge px-1.5 font-mono text-xs leading-5 ui-motion hover:bg-ui-hover" :title="t('panel.changes')" data-composer-changes @click="layout.requestDetailsOpen()"><span class="text-ui-success">+{{ changes.additions }}</span> <span class="text-ui-danger">−{{ changes.deletions }}</span></button>
    </div>
    <div ref="dropZoneRef" class="composer-shell relative squircle-2xl border bg-ui-surface ui-motion duration-[var(--ui-duration-base)] focus-within:border-ui-accent/50" :class="isOverDropZone ? 'composer-dropping border-ui-accent bg-ui-accent/5' : 'border-ui-border'">
      <ComposerCompletions v-if="completion.trigger" :id="completionId" :candidates="completion.candidates" :selected="completion.selected" :loading="completion.loading" :error="completion.error" :truncated="completion.truncated" :kind="completion.trigger.kind" @select="completion.accept" @highlight="completion.selected = $event" />
      <span v-if="showTarget && submitting" class="composer-creation-beam" aria-hidden="true" />
      <input ref="fileInput" type="file" multiple class="sr-only" data-composer-file-input @change="onFilesPicked" />
      <div v-if="fileReadError" role="alert" class="flex items-center gap-2 px-3 pt-3 text-xs text-ui-danger">
        <span>{{ fileReadError }}</span>
        <button type="button" :aria-label="t('common.close')" @click="fileReadError = ''"><X :size="14" aria-hidden="true" /></button>
      </div>
      <ComposerInlineComments
        v-if="activeSessionId && pendingCommentThreads.length"
        :session-id="activeSessionId"
        :threads="pendingCommentThreads"
        :disabled="disabled || submitting"
      />
      <ul v-if="attachments.length" class="m-0 flex list-none flex-wrap gap-2 px-3 pt-3 pb-0" :aria-label="t('composer.attachments')" data-composer-attachments>
        <li
          v-for="item in attachments"
          :key="item.id"
          :data-attachment-id="item.id"
          :data-comment-active="isCommentChip(item) && isCommentActive(item.id) ? 'true' : undefined"
          :data-preview="itemPreview(item) ? item.id : undefined"
          :data-preview-content="itemPreview(item)?.content"
          class="ui-pop-in squircle-md inline-flex flex-wrap items-center gap-2 overflow-hidden border bg-ui-canvas px-2.5 py-1.5 text-xs ui-motion has-[button:focus-visible]:border-ui-focus"
          :class="[item.kind === 'pasted_text' && expandedIds.has(item.id) ? 'w-full' : 'max-w-full', attachmentUpload(item)?.status === 'error' ? 'border-ui-danger/50' : isCommentChip(item) && isCommentActive(item.id) ? 'border-ui-accent bg-ui-accent/10' : 'border-ui-border']"
          :data-attachment-kind="item.kind"
          @pointerenter="isCommentChip(item) && (hoveredCommentId = item.id)"
          @pointerleave="hoveredCommentId === item.id && (hoveredCommentId = null)"
        >
          <span
            v-if="attachmentUpload(item)?.status === 'uploading'"
            role="progressbar"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="Math.round((attachmentUpload(item)?.progress ?? 0) * 100)"
            :aria-label="t('composer.uploadingAttachment', { name: attachmentLabel(item), percent: Math.round((attachmentUpload(item)?.progress ?? 0) * 100) })"
            :title="t('composer.uploadingAttachment', { name: attachmentLabel(item), percent: Math.round((attachmentUpload(item)?.progress ?? 0) * 100) })"
            data-attachment-progress
            class="inline-flex h-4 w-4 shrink-0 items-center justify-center"
          >
            <svg viewBox="0 0 16 16" class="h-4 w-4 -rotate-90" aria-hidden="true">
              <circle cx="8" cy="8" r="6" fill="none" class="stroke-ui-border" stroke-width="2" />
              <circle
                cx="8"
                cy="8"
                r="6"
                fill="none"
                class="stroke-ui-accent"
                stroke-width="2"
                stroke-linecap="round"
                :stroke-dasharray="37.7"
                v-spring="{ strokeDashoffset: 37.7 * (1 - (attachmentUpload(item)?.progress ?? 0)) }"
              />
            </svg>
          </span>
          <CircleAlert
            v-else-if="attachmentUpload(item)?.status === 'error'"
            :size="14"
            class="shrink-0 text-ui-danger"
            :title="attachmentUpload(item)?.error || t('composer.uploadFailed')"
            aria-hidden="true"
          />
          <img
            v-else-if="itemThumbnailSrc(item)"
            :src="itemThumbnailSrc(item)"
            :alt="attachmentLabel(item)"
            class="squircle-sm h-6 w-6 shrink-0 cursor-pointer object-cover"
            @click="previewAttachment(item)"
          />
          <component :is="item.item.kind === 'issue' ? CircleDot : GitPullRequest" v-else-if="item.kind === 'github'" :size="14" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <FileText v-else-if="item.kind === 'pasted_text' || (item.kind === 'stored_workspace' && item.attachmentType === 'resource')" :size="14" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <File v-else :size="14" class="shrink-0 text-ui-text-muted" :class="itemPreview(item) && 'cursor-zoom-in'" aria-hidden="true" @click="previewAttachment(item)" />
          <component
            :is="isCommentChip(item) ? 'button' : 'span'"
            :type="isCommentChip(item) ? 'button' : undefined"
            :data-comment-locate="isCommentChip(item) ? '' : undefined"
            class="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-medium text-ui-text outline-none"
            :class="isCommentChip(item) ? 'cursor-pointer hover:underline' : itemPreview(item) && 'cursor-zoom-in hover:underline'"
            :title="item.kind === 'machine_file' ? item.path : attachmentUpload(item)?.error || attachmentLabel(item)"
            @click="previewAttachment(item)"
          >{{ attachmentLabel(item) }}</component>
          <span v-if="item.kind === 'pasted_text' && item.comment?.kind === 'region'" data-comment-region-badge class="shrink-0 rounded bg-ui-accent/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-ui-accent">#{{ regionBadgeIndex(item) }}</span>
          <span v-else-if="item.kind === 'pasted_text'" class="shrink-0 rounded bg-ui-badge px-1.5 py-0.5 text-[11px] text-ui-text-muted">{{ t("composer.pastedTextLines", item.lines) }}</span>
          <span v-else-if="item.kind !== 'github' && item.kind !== 'stored_workspace' && item.size !== undefined" class="shrink-0 text-[11px] tabular-nums text-ui-text-muted">{{ fileSize(item.size) }}</span>
          <button v-if="item.kind === 'pasted_text'" type="button" data-attachment-expand class="inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-ui-text-muted outline-none ui-motion hover:bg-ui-hover hover:text-ui-text" :aria-expanded="expandedIds.has(item.id)" :aria-label="t(expandedIds.has(item.id) ? 'agent.collapseText' : 'agent.expandText')" :title="t(expandedIds.has(item.id) ? 'agent.collapseText' : 'agent.expandText')" @click="toggleExpanded(item.id)">
            <component :is="expandedIds.has(item.id) ? ChevronUp : ChevronDown" :size="12" aria-hidden="true" />
          </button>
          <button v-if="item.kind === 'pasted_text' && !item.comment" type="button" data-attachment-unfold class="inline-flex h-4 shrink-0 cursor-pointer items-center justify-center rounded px-1 text-[11px] text-ui-text-muted outline-none ui-motion hover:bg-ui-hover hover:text-ui-text" :aria-label="t('agent.expandText')" :title="t('agent.expandText')" :disabled="disabled || submitting" @click="unfoldPastedText(item)">{{ t("agent.expandText") }}</button>
          <button
            v-if="attachmentUpload(item)?.status === 'error'"
            type="button"
            data-attachment-retry
            class="inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-ui-danger ui-motion hover:bg-ui-hover"
            :title="attachmentUpload(item)?.error || t('composer.uploadFailed')"
            :aria-label="t('composer.retryUpload', { name: attachmentLabel(item) })"
            :disabled="disabled || submitting"
            @click="retryUpload(item)"
          >
            <RotateCw :size="12" aria-hidden="true" />
          </button>
          <button type="button" class="inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-ui-text-muted outline-none ui-motion hover:bg-ui-hover hover:text-ui-text" :aria-label="t('composer.removeAttachment', { name: attachmentLabel(item) })" :disabled="disabled || submitting" @click="removeAttachment(item.id)">
            <X :size="12" aria-hidden="true" />
          </button>
          <textarea v-if="item.kind === 'pasted_text' && expandedIds.has(item.id) && !item.comment" data-attachment-payload-text class="-mx-2.5 -mb-1.5 mt-0.5 max-h-40 w-[calc(100%+1.25rem)] resize-y overflow-auto border-0 border-t border-ui-border bg-ui-surface/70 p-2.5 font-mono text-xs leading-5 text-ui-text outline-none select-text" :value="item.text" :aria-label="attachmentLabel(item)" :readonly="disabled || submitting" @input="updatePastedText(item, ($event.target as HTMLTextAreaElement).value)" />
          <pre v-else-if="item.kind === 'pasted_text' && expandedIds.has(item.id)" data-attachment-payload-text class="-mx-2.5 -mb-1.5 mt-0.5 max-h-40 w-[calc(100%+1.25rem)] overflow-auto border-t border-ui-border bg-ui-surface/70 p-2.5 font-mono text-xs leading-5 text-ui-text-muted select-text whitespace-pre-wrap">{{ item.text }}</pre>
        </li>
      </ul>
      <ul v-if="mentions.length" class="m-0 flex list-none flex-wrap gap-2 px-3 pt-3 pb-0" :aria-label="t('composer.completions.references')" data-composer-mentions>
        <li v-for="mention in mentions" :key="mention.id" class="ui-pop-in inline-flex max-w-full items-center gap-1.5 rounded-lg border border-ui-border bg-ui-canvas px-2.5 py-1.5 text-xs" :data-mention-kind="mention.reference.kind">
          <component :is="mention.reference.kind === 'file' ? File : mention.reference.kind === 'session' ? MessageSquare : Sparkles" :size="14" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <span class="truncate text-ui-text" :title="mention.token">{{ mention.token }}</span>
          <button type="button" class="inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text" :aria-label="t('composer.completions.remove', { name: mention.token })" :disabled="disabled || submitting" @click="completion.remove(mention.id)"><X :size="12" aria-hidden="true" /></button>
        </li>
      </ul>
      <slot name="before-input" />
      <textarea ref="textarea" data-composer-input :value="draft" rows="2" role="combobox" aria-autocomplete="list" :aria-expanded="!!completion.trigger" :aria-controls="completion.trigger ? completionId : undefined" :aria-activedescendant="completion.trigger && completion.candidates.length ? `${completionId}-${completion.selected}` : undefined" :style="textareaFadeStyle" class="ui-scroll-mask block max-h-60 min-h-14 w-full resize-none bg-transparent px-4 pt-3 text-[15px] leading-6 outline-none select-text placeholder:text-ui-text-faint" :aria-label="t('composer.label')" :placeholder="placeholder" :readonly="!!hosted && submitting" :disabled="!!hosted && disabled && !submitting" @input="completion.input" @focus="completion.focused = true; completion.cursor()" @blur="completion.focused = false" @click="completion.cursor" @select="completion.cursor" @keyup="completion.cursor" @compositionstart="completion.composing = true" @compositionend="completion.composing = false; completion.input($event)" @keydown="keydown" @paste="onPaste" />
      <div v-if="dictation.active" class="relative mx-3 mb-2 flex items-center justify-center rounded-lg bg-ui-accent/5 px-10 py-2" data-dictation-panel>
        <div class="flex h-7 shrink-0 items-center gap-0.5" role="img" :aria-label="t(`dictation.${dictation.state}`)" data-dictation-waveform>
          <!-- Animate compositor scale on fixed-size bars instead of height so iOS WebKit does not reallocate backing IOSurfaces every frame. -->
          <span v-for="(level, index) in dictation.levels" :key="index" class="h-[26px] w-0.5 origin-center rounded-full bg-ui-accent [scale:1] transition-opacity duration-100 motion-reduce:transition-none" v-spring="{ scale: `1 ${(3 + level * 23) / 26}` }" :style="{ opacity: 0.3 + level * 0.7 }" />
        </div>
        <UiButton variant="ghost" size="icon" type="button" class="absolute right-2 h-7 w-7" :title="t('dictation.cancel')" :aria-label="t('dictation.cancel')" data-dictation-cancel @click="dictation.cancel()"><X :size="14" aria-hidden="true" /></UiButton>
      </div>
      <div class="flex items-center gap-1 px-3 pb-2.5">
        <UiDropdownMenu v-if="canCompose" :label="t('composer.attach')" :title="t('composer.attach')" trigger-class="ui-button-ghost h-7 w-7 shrink-0 p-0" :trigger-attrs="{ 'data-composer-attach': '' }" :disabled="disabled || submitting" side="top" menu-class="min-w-52">
          <template #trigger><Plus :size="16" :stroke-width="1.75" aria-hidden="true" /></template>
          <UiMenuItem :icon="Upload" data-attach-local @select="fileInput?.click()">{{ t("composer.uploadLocalFiles") }}</UiMenuItem>
          <UiMenuItem v-if="location" :icon="HardDrive" :disabled="!fileTarget || !filesApi" data-attach-machine opens-dialog @select="filePickerOpen = true">{{ t("composer.chooseMachineFiles") }}</UiMenuItem>
        </UiDropdownMenu>
        <slot name="toolbar" />
        <AgentConfigurationSelector v-if="location && !workspaceAgent" ref="configurationSelector" :workspace-id="location.workspace?.id" :session-id="location.session?.id" :machine-name="location.machine.name" :disabled="settingsDisabled || activeTurn" @loading="configurationLoading = $event" @configuration="configuration = $event" />
        <button
          v-if="location && !workspaceAgent"
          type="button"
          class="ui-button-ghost h-7 w-7 shrink-0 p-0"
          :aria-pressed="yoloEnabled"
          :aria-label="t('composer.yoloHint')"
          :title="t('composer.yoloHint')"
          :disabled="settingsDisabled"
          data-composer-yolo
          @click="toggleYolo"
        >
          <Zap :size="16" :stroke-width="1.75" :fill="yoloEnabled ? 'currentColor' : 'none'" class="shrink-0" :class="yoloEnabled && 'text-ui-accent'" aria-hidden="true" />
        </button>
        <slot name="context" />
        <div class="ml-auto flex shrink-0 items-center gap-1">
          <AgentUsage v-if="workspaceAgent" coordinator :usage="coordinatorUsage" />
          <AgentUsage v-else-if="usage" :key="location?.session?.id" :usage="usage" />
          <UiButton v-if="dictation.visible" variant="ghost" size="icon" type="button" :class="dictation.active ? 'ui-nav-active' : dictation.error ? 'text-ui-danger' : undefined" :aria-pressed="dictation.active" :title="dictationLabel" :aria-label="dictationLabel" :disabled="disabled || submitting || !canCompose || dictation.state === 'starting' || dictation.state === 'stopping'" data-composer-dictation @mousedown.prevent @click="dictation.toggle">
            <Square v-if="dictation.active" :size="11" :stroke-width="0" fill="currentColor" aria-hidden="true" />
            <Mic v-else :size="16" :stroke-width="1.75" aria-hidden="true" />
          </UiButton>
          <UiButton v-if="canCancel && (empty || (hosted && disabled))" variant="primary" size="icon" class="ml-1 rounded-full" :title="cancelLabel ?? t('agent.cancelTurn')" :aria-label="cancelLabel ?? t('agent.cancelTurn')" @click="emit('cancel')"><Square :size="11" :stroke-width="0" fill="currentColor" aria-hidden="true" /></UiButton>
          <UiButton v-else variant="primary" size="icon" class="composer-send ml-1 rounded-full" :title="sendLabel" :aria-label="sendLabel" :disabled="disabled || submitting || submitInFlight || preparing || configurationLoading || preparingAttachments || submitBlocked || !canCompose || (empty && !dictation.active)" @click="submit()"><CornerDownRight v-if="steerOnSend" :size="16" :stroke-width="1.75" aria-hidden="true" /><ArrowUp v-else v-spring-hover="-1" :size="16" :stroke-width="1.75" class="composer-send-arrow" aria-hidden="true" /></UiButton>
        </div>
      </div>
    </div>
    <ConfirmDialog
      v-if="confirmingYolo"
      :title="t('composer.yoloConfirmation.title')"
      :description="t('composer.yoloConfirmation.description')"
      :confirm-label="t('composer.yoloConfirmation.confirm')"
      :confirm="async () => { yoloConfirmation.confirm() }"
      @close="yoloConfirmation.cancel()"
    />
    <PathPickerDialog
      v-if="filePickerOpen && location && fileTarget && filesApi"
      :source="{ kind: 'file', api: filesApi, target: fileTarget }"
      :initial-path="initialPickerPath"
      :machine-name="location.machine.name"
      @select-files="onMachineFilesSelected"
      @cancel="filePickerOpen = false"
    />
    <PathPickerDialog
      v-if="folderPickerOpen && location && browseDirectories"
      :source="{ kind: 'folder', browse: browseDirectories }"
      :initial-path="cwd ?? defaultWorkingDirectory"
      :machine-name="location.machine.name"
      @select-folder="onWorkingDirectorySelected"
      @cancel="folderPickerOpen = false"
    />
  </div>
</template>

<style scoped>
/* Send springs forward when it becomes available; its arrow nudges up on hover. */
.composer-send:enabled { animation: composer-send-ready var(--ui-duration-slow) var(--ui-ease-spring); }
@keyframes composer-send-ready {
  from { scale: 0.8; }
}

@property --deskfleet-composer-beam-angle {
  syntax: "<angle>";
  initial-value: 0deg;
  inherits: true;
}

.composer-creation-beam {
  --beam-colors:
    radial-gradient(ellipse at 15% 0%, #3478d4, transparent 55%),
    radial-gradient(ellipse at 75% 0%, #ce753b, transparent 50%),
    radial-gradient(ellipse at 100% 65%, #bf4c9b, transparent 50%),
    radial-gradient(ellipse at 60% 100%, #7652d5, transparent 55%),
    radial-gradient(ellipse at 0% 80%, #259886, transparent 50%);
  position: absolute;
  inset: -1px;
  z-index: 1;
  border-radius: inherit;
  corner-shape: inherit;
  /* Clip the decoration only: the composer's menus must remain free to overflow. */
  overflow: hidden;
  pointer-events: none;
  mask-image: conic-gradient(
    from var(--deskfleet-composer-beam-angle),
    transparent 0% 15%, #000 45% 65%, transparent 95%
  );
  animation: composer-beam-sweep 2.3s linear infinite, composer-beam-appear 180ms ease-out;
}
:global(:is(:root.dark:not([data-theme="light"]), [data-theme="dark"])) .composer-creation-beam {
  --beam-colors:
    radial-gradient(ellipse at 15% 0%, #4996ff, transparent 55%),
    radial-gradient(ellipse at 75% 0%, #ef8d51, transparent 50%),
    radial-gradient(ellipse at 100% 65%, #dc6bb8, transparent 50%),
    radial-gradient(ellipse at 60% 100%, #9171f8, transparent 55%),
    radial-gradient(ellipse at 0% 80%, #43baa8, transparent 50%);
}

.composer-creation-beam::before,
.composer-creation-beam::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  corner-shape: inherit;
  background: var(--beam-colors);
  mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
  mask-composite: exclude;
}

.composer-creation-beam::before {
  padding: 1.5px;
  opacity: 0.9;
}

.composer-creation-beam::after {
  padding: 6px;
  filter: blur(6px);
  opacity: 0.3;
}

@keyframes composer-beam-sweep {
  to { --deskfleet-composer-beam-angle: 360deg; }
}

@keyframes composer-beam-appear {
  from { opacity: 0; }
  to { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .composer-creation-beam, .composer-send:enabled { animation: none; }
}
</style>
