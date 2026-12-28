import { reactive } from "vue"
import type { GithubRepositoryItem } from "@deskfleet/client/central"
import type { AgentInput } from "@deskfleet/protocol/agent"
import type { GitChangeKind } from "@deskfleet/protocol/git"
import type { SuperAttachmentInfo, SuperAttachmentRequest } from "@deskfleet/protocol/super-agent"
import { truncateGeneratedTitle } from "@deskfleet/protocol/titles"
import { filePathToUri, type FileEntry, type FilesApi, type FileTarget } from "@deskfleet/client/files"
import { getActiveCommentsSdk } from "../core/container.ts"
import { githubReferenceLabel } from "./github-composer-reference.ts"
import { resolvePreviewContribution, type PreviewCommentWindow } from "./preview.ts"

export const PASTED_TEXT_LINE_THRESHOLD = 25
export const PASTED_TEXT_CHAR_THRESHOLD = 1500

export interface LineCommentSelection { startIndex: number; endIndex: number }
export interface BlockCommentSelection extends LineCommentSelection { startLine: number; endLine: number }
export interface RegionBounds { x: number; y: number; width: number; height: number }
export interface CommentPreviewImage { mimeType: string; data: string }
export type CommentOrigin =
  | { kind: "preview"; window: PreviewCommentWindow }
  | { kind: "git-diff"; repositoryId: string; path: string; changeKind: GitChangeKind }
  | { kind: "plugin"; originId: string; params?: Readonly<Record<string, unknown>> }
export type CommentAnchor =
  | ({ kind: "lines"; targetKey: string; previewId?: string; origin?: CommentOrigin } & LineCommentSelection)
  | ({ kind: "region"; targetKey: string; previewId?: string; origin?: CommentOrigin } & RegionBounds)
  | ({ kind: "blocks"; targetKey: string; previewId?: string; origin?: CommentOrigin } & BlockCommentSelection)

export type ComposerAttachment =
  | { id: string; kind: "github"; item: GithubRepositoryItem }
  | { id: string; kind: "image"; name: string; mimeType: string; data: string; size: number }
  | { id: string; kind: "pasted_text"; text: string; lines: number; label?: string; uri?: string; comment?: CommentAnchor; previewImage?: CommentPreviewImage }
  | { id: string; kind: "local_file"; name: string; mimeType?: string; size: number; bytes: Uint8Array; uploadedUri?: string; uploadedTargetKey?: string; attachmentGrant?: string }
  | { id: string; kind: "machine_file"; name: string; path: string; uri: string; size?: number; attachmentGrant?: string }
  | { id: string; kind: "stored_workspace"; sourceMessageId: string; index: number; attachmentType: SuperAttachmentInfo["type"]; name: string; previewDataUrl?: string }

export interface AttachmentUploadState {
  status: "uploading" | "uploaded" | "error"
  transferredBytes: number
  totalBytes: number
  progress: number
  targetKey: string
  uri?: string
  attachmentGrant?: string
  error?: string
}

const uploadStates = reactive(new Map<string, AttachmentUploadState>())
const activeUploads = new Map<string, { targetKey: string; controller: AbortController }>()

export function attachmentTargetKey(target: FileTarget | undefined): string | undefined {
  if (!target) return undefined
  return target.kind === "local" ? `local:${target.grantId ?? ""}` : `machine:${target.teamId}:${target.machineId}`
}

export function isAttachmentUploadedForTarget(
  item: Extract<ComposerAttachment, { kind: "local_file" }>,
  target: FileTarget | undefined,
): boolean {
  const key = attachmentTargetKey(target)
  const tracked = uploadStates.get(item.id)
  if (tracked && (!key || tracked.targetKey === key) && tracked.status === "uploaded" && tracked.uri) {
    item.attachmentGrant ??= tracked.attachmentGrant
    item.uploadedUri ??= tracked.uri
    item.uploadedTargetKey ??= tracked.targetKey
    return true
  }
  return !!item.uploadedUri && (!item.uploadedTargetKey || (!!key && item.uploadedTargetKey === key))
}

export function getAttachmentUploadState(item: ComposerAttachment, target: FileTarget | undefined): AttachmentUploadState | undefined {
  if (item.kind !== "local_file") return undefined
  if (isAttachmentUploadedForTarget(item, target)) {
    return {
      status: "uploaded",
      transferredBytes: item.size,
      totalBytes: item.size,
      progress: 1,
      targetKey: attachmentTargetKey(target) ?? item.uploadedTargetKey ?? "",
      uri: item.uploadedUri,
    }
  }
  const state = uploadStates.get(item.id)
  const key = attachmentTargetKey(target)
  return state && (!key || state.targetKey === key) ? state : undefined
}

export function hasIncompleteAttachmentUploads(attachments: readonly ComposerAttachment[], target: FileTarget | undefined): boolean {
  return attachments.some(item => item.kind === "local_file" && !isAttachmentUploadedForTarget(item, target))
}

export function cancelAttachmentUpload(id: string): void {
  activeUploads.get(id)?.controller.abort()
  activeUploads.delete(id)
  uploadStates.delete(id)
}

function isDraftAttachmentUri(uri: string | undefined): boolean {
  return Boolean(uri && /^file:/iu.test(uri) && /(?:^|\/)session-attachments\/\.drafts\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//iu.test(uri))
}

export function invalidateDraftAttachmentUploads(attachments: readonly ComposerAttachment[]): boolean {
  let invalidated = false
  for (const item of attachments) {
    if (item.kind !== "local_file") continue
    if (!isDraftAttachmentUri(item.uploadedUri ?? uploadStates.get(item.id)?.uri)) continue
    cancelAttachmentUpload(item.id)
    item.uploadedUri = undefined
    item.uploadedTargetKey = undefined
    item.attachmentGrant = undefined
    invalidated = true
  }
  return invalidated
}

async function startAttachmentUpload(
  item: Extract<ComposerAttachment, { kind: "local_file" }>,
  target: FileTarget,
  targetKey: string,
  sessionId: string | undefined,
  filesApi: FilesApi,
): Promise<void> {
  if (!filesApi.uploadAttachment) return
  cancelAttachmentUpload(item.id)
  if (item.uploadedTargetKey && item.uploadedTargetKey !== targetKey) {
    item.uploadedUri = undefined
    item.uploadedTargetKey = undefined
    item.attachmentGrant = undefined
  }
  const controller = new AbortController()
  const state: AttachmentUploadState = reactive({
    status: "uploading",
    transferredBytes: 0,
    totalBytes: item.size,
    progress: item.size === 0 ? 1 : 0,
    targetKey,
  })
  uploadStates.set(item.id, state)
  activeUploads.set(item.id, { targetKey, controller })
  try {
    const uploaded = await filesApi.uploadAttachment(
      { target, ...(sessionId ? { sessionId } : { draftId: item.id }), name: item.name, data: item.bytes },
      {
        signal: controller.signal,
        onProgress: ({ transferredBytes, totalBytes }) => {
          if (controller.signal.aborted || uploadStates.get(item.id) !== state) return
          state.transferredBytes = transferredBytes
          state.totalBytes = totalBytes
          state.progress = totalBytes > 0 ? Math.max(0, Math.min(1, transferredBytes / totalBytes)) : 1
        },
      },
    )
    if (controller.signal.aborted) return
    item.attachmentGrant = uploaded.attachmentGrant
    item.uploadedUri = uploaded.uri
    item.uploadedTargetKey = targetKey
    if (uploadStates.get(item.id) === state) {
      Object.assign(state, { status: "uploaded", transferredBytes: item.size, totalBytes: item.size, progress: 1, uri: uploaded.uri, attachmentGrant: uploaded.attachmentGrant })
    }
  } catch (reason) {
    if (controller.signal.aborted || uploadStates.get(item.id) !== state) return
    state.status = "error"
    state.error = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (activeUploads.get(item.id)?.controller === controller) activeUploads.delete(item.id)
  }
}

export function retryAttachmentUpload(params: {
  item: Extract<ComposerAttachment, { kind: "local_file" }>
  target: FileTarget | undefined
  sessionId?: string
  filesApi: FilesApi | null | undefined
}): void {
  const key = attachmentTargetKey(params.target)
  if (!params.target || !key || !params.filesApi?.uploadAttachment) return
  params.item.uploadedUri = undefined
  params.item.uploadedTargetKey = undefined
  params.item.attachmentGrant = undefined
  void startAttachmentUpload(params.item, params.target, key, params.sessionId, params.filesApi)
}

export function syncAttachmentUploads(params: {
  attachments: readonly ComposerAttachment[]
  target: FileTarget | undefined
  sessionId?: string
  filesApi: FilesApi | null | undefined
}): void {
  const key = attachmentTargetKey(params.target)
  if (!params.target || !key || !params.filesApi?.uploadAttachment) return
  for (const item of params.attachments) {
    if (item.kind !== "local_file" || isAttachmentUploadedForTarget(item, params.target)) continue
    if (activeUploads.get(item.id)?.targetKey === key) continue
    const state = uploadStates.get(item.id)
    if (state?.targetKey === key && state.status === "error") continue
    void startAttachmentUpload(item, params.target, key, params.sessionId, params.filesApi)
  }
}

export function countLines(text: string): number {
  return text.split(/\r\n|\r|\n/u).length
}

export function shouldFoldPastedText(text: string): boolean {
  return Boolean(text.trim()) && (text.length >= PASTED_TEXT_CHAR_THRESHOLD || countLines(text) >= PASTED_TEXT_LINE_THRESHOLD)
}

export function createPastedTextAttachment(text: string): ComposerAttachment {
  return { id: crypto.randomUUID(), kind: "pasted_text", text, lines: countLines(text) }
}

export function pathToFileUri(filePath: string): string {
  return /^file:\/\//iu.test(filePath) ? filePath : filePathToUri(filePath)
}

export function createMachineFileAttachment(entry: Pick<FileEntry, "name" | "path" | "size" | "attachmentGrant">): ComposerAttachment {
  return { id: crypto.randomUUID(), kind: "machine_file", name: entry.name, path: entry.path, uri: pathToFileUri(entry.path), size: entry.size, ...(entry.attachmentGrant && { attachmentGrant: entry.attachmentGrant }) }
}

export function createStoredWorkspaceAttachment(
  sourceMessageId: string,
  index: number,
  info: SuperAttachmentInfo,
  id: string = crypto.randomUUID(),
): Extract<ComposerAttachment, { kind: "stored_workspace" }> {
  return {
    id,
    kind: "stored_workspace",
    sourceMessageId,
    index,
    attachmentType: info.type,
    name: info.name,
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  const raw = bytes as Uint8Array & { toBase64?(): string }
  if (raw.toBase64) return raw.toBase64()
  // Older WebViews. Keep blocks aligned to triples so only the last can pad.
  const parts: string[] = []
  const chunkSize = 3 * 8192
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))))
  }
  return parts.join("")
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
  "image/vnd.microsoft.icon": ".ico",
}

function attachmentFileName(file: File): string {
  const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? ""
  const extension = IMAGE_EXTENSIONS[mime]
  const raw = file.name.trim()
  if (!raw) return extension ? `image${extension}` : mime.startsWith("image/") ? "image.png" : "attachment"
  if (extension && !/\.[a-z0-9]+$/iu.test(raw)) return `${raw}${extension}`
  return raw
}

export async function attachmentsFromFiles(files: Iterable<File>, current = () => true): Promise<ComposerAttachment[]> {
  const result: ComposerAttachment[] = []
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (!current()) return []
    result.push({
      id: crypto.randomUUID(),
      kind: "local_file",
      name: attachmentFileName(file),
      ...(file.type ? { mimeType: file.type } : {}),
      size: bytes.byteLength,
      bytes,
    })
  }
  return result
}

export function hasSubmittableText(draft: string, attachments: readonly ComposerAttachment[]): boolean {
  return Boolean(draft.trim()) || attachments.some(item =>
    item.kind === "github"
    || item.kind === "image"
    || item.kind === "local_file"
    || item.kind === "machine_file"
    || item.kind === "stored_workspace"
    || item.kind === "pasted_text" && Boolean(item.text.trim()))
}

export function sessionTitleFromDraft(draft: string, attachments: readonly ComposerAttachment[]): string {
  const trimmed = draft.trim()
  if (trimmed) return truncateGeneratedTitle(trimmed.split(/\r\n|\r|\n/u)[0]!)
  for (const attachment of attachments) {
    if (attachment.kind === "github") return truncateGeneratedTitle(githubReferenceLabel(attachment.item))
    if (attachment.kind === "pasted_text" && attachment.text.trim()) return truncateGeneratedTitle(attachment.text.trim().split(/\r\n|\r|\n/u)[0]!)
    if (attachment.kind === "image" || attachment.kind === "local_file" || attachment.kind === "machine_file" || attachment.kind === "stored_workspace") {
      return truncateGeneratedTitle(attachment.name)
    }
  }
  return "Session"
}

function attachmentToBlocks(item: Exclude<ComposerAttachment, { kind: "stored_workspace" }>, uri?: string): AgentInput["content"] {
  if (item.kind === "github") {
    const reference = item.item
    const type = reference.kind === "issue" ? "GitHub Issue" : "GitHub Pull Request"
    const text = [`${type} ${githubReferenceLabel(reference)}`, reference.url, "", reference.body].join("\n")
    return [{ type: "resource", resource: { uri: reference.url, mimeType: "text/markdown", text } }]
  }
  if (item.kind === "image") return [{ type: "image", mimeType: item.mimeType, data: item.data }]
  if (item.kind === "pasted_text") {
    const resourceUri = item.uri ?? `deskfleet://pasted-text/${item.id}.txt`
    if (item.comment) {
      const normalizeContext = {
        uri: resourceUri,
        text: item.text,
        label: item.label,
        comment: item.comment,
        previewImage: item.previewImage,
      }
      if (item.comment.origin?.kind === "plugin") {
        const originContribution = getActiveCommentsSdk()?.resolveOrigin(item.comment.origin.originId)
        if (originContribution?.normalizeToLlmContent) {
          return originContribution.normalizeToLlmContent(normalizeContext)
        }
      }
      const colonIndex = item.comment.targetKey.lastIndexOf(":")
      const inferredPreviewId = item.comment.previewId
        ?? (colonIndex >= 0 ? item.comment.targetKey.slice(colonIndex + 1) : undefined)
      const contribution = resolvePreviewContribution(inferredPreviewId)
      if (contribution?.comments) {
        return contribution.comments.normalizeToLlmContent(normalizeContext)
      }
    }
    const resource: AgentInput["content"][number] = {
      type: "resource",
      resource: { uri: resourceUri, mimeType: "text/plain", text: item.text },
    }
    return item.previewImage
      ? [resource, { type: "image", mimeType: item.previewImage.mimeType, data: item.previewImage.data }]
      : [resource]
  }
  if (item.kind === "machine_file") return [{ type: "resource_link", uri: item.uri, name: item.name, ...(item.size !== undefined ? { size: item.size } : {}) }]
  return [{
    type: "resource_link",
    uri: uri ?? item.uploadedUri ?? `file:///attachment/${encodeURIComponent(item.name)}`,
    name: item.name,
    ...(item.mimeType ? { mimeType: item.mimeType } : {}),
    size: item.size,
  }]
}

/** Pass files-channel grants only to the workspace host that validates them. */
export function workspacePromptAttachments(attachments: readonly ComposerAttachment[]): AgentInput["content"] {
  const blocks: AgentInput["content"] = []
  for (const item of attachments) {
    if (item.kind === "stored_workspace") continue
    for (const block of attachmentToBlocks(item, item.kind === "local_file" ? item.uploadedUri : undefined)) {
      if (block.type === "resource_link" && (item.kind === "local_file" || item.kind === "machine_file") && item.attachmentGrant) {
        block._meta = { "deskfleet/attachmentGrant": item.attachmentGrant }
      }
      blocks.push(block)
    }
  }
  return blocks
}

/** Extract preserved references to immutable attachments stored on an earlier SA user message. */
export function workspaceReusedAttachments(attachments: readonly ComposerAttachment[]): SuperAttachmentRequest[] {
  const refs: SuperAttachmentRequest[] = []
  for (const item of attachments) {
    if (item.kind !== "stored_workspace") continue
    refs.push({ messageId: item.sourceMessageId, index: item.index })
  }
  return refs
}

const MAX_OPTIMISTIC_INLINE_IMAGE_BYTES = 8 * 1024 * 1024

function localFileImageMime(item: Extract<ComposerAttachment, { kind: "local_file" }>): string | undefined {
  const explicit = item.mimeType?.split(";")[0]?.trim().toLowerCase()
  if (explicit) return explicit in IMAGE_EXTENSIONS ? explicit : undefined
  const extension = item.name.match(/\.[a-z0-9]+$/iu)?.[0]?.toLowerCase()
  if (!extension) return undefined
  if (extension === ".jpeg") return "image/jpeg"
  for (const [mime, ext] of Object.entries(IMAGE_EXTENSIONS)) {
    if (ext === extension) return mime
  }
  return undefined
}

export function previewPromptContent(draft: string, attachments: readonly ComposerAttachment[]): AgentInput["content"] {
  const blocks: AgentInput["content"] = []
  for (const item of attachments) {
    if (item.kind === "stored_workspace") continue
    if (item.kind === "local_file" && item.bytes.byteLength > 0 && item.bytes.byteLength <= MAX_OPTIMISTIC_INLINE_IMAGE_BYTES) {
      const mimeType = localFileImageMime(item)
      if (mimeType) {
        blocks.push({ type: "image", mimeType, data: bytesToBase64(item.bytes) })
        continue
      }
    }
    blocks.push(...attachmentToBlocks(item))
  }
  if (draft.trim()) blocks.push({ type: "text", text: draft })
  return blocks
}

export async function buildPromptContent(params: {
  draft: string
  attachments: ComposerAttachment[]
  sessionId: string
  target?: FileTarget
  filesApi?: FilesApi | null
}): Promise<AgentInput["content"]> {
  const blocks: AgentInput["content"] = []
  for (const item of params.attachments) {
    if (item.kind === "stored_workspace") continue
    if (item.kind === "local_file" && !item.uploadedUri) {
      if (!params.filesApi?.uploadAttachment || !params.target) throw new Error("File transfer is unavailable for this machine.")
      const uploaded = await params.filesApi.uploadAttachment({ target: params.target, sessionId: params.sessionId, name: item.name, data: item.bytes })
      item.uploadedUri = uploaded.uri
      item.uploadedTargetKey = attachmentTargetKey(params.target)
      item.attachmentGrant = uploaded.attachmentGrant
    }
    blocks.push(...attachmentToBlocks(item, item.kind === "local_file" ? item.uploadedUri : undefined))
  }
  if (params.draft.trim()) blocks.push({ type: "text", text: params.draft })
  return blocks
}
