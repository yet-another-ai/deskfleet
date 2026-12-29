import type { AgentInput } from "@deskfleet/protocol/agent"
import { getActiveCommentsSdk } from "../core/container.ts"
import type { CommentNormalizationContext } from "../sdk/comments.ts"
import type { CommentAnchor, CommentPreviewImage, LineCommentSelection } from "./composer-attachments.ts"
import { resolvePreviewContribution, type PreviewCommentTarget } from "./preview.ts"

export type CommentAuthor = "user" | "agent"
export type CommentThreadStatus = "draft" | "submitted" | "resolved"

export interface CommentMessage {
  id: string
  author: CommentAuthor
  authorName?: string
  authorEmail?: string
  providerIcon?: string
  providerTemplate?: string
  body: string
  createdAt: string
  sentAt?: string
  updatedAt?: string
}

/** Protocol-ready inline comment thread shared across Changes, Previews, and future Agent comments. */
export interface CommentThread {
  id: string
  sessionId: string
  anchor: CommentAnchor
  label: string
  uri: string
  quote: string
  previewImage?: CommentPreviewImage
  status: CommentThreadStatus
  messages: CommentMessage[]
  createdAt: string
  updatedAt: string
}

export interface CreateCommentThreadInput extends Pick<CommentThread, "sessionId" | "anchor" | "label" | "uri" | "quote" | "previewImage"> {
  id?: string
  body?: string
  author?: CommentAuthor
  status?: CommentThreadStatus
}

export const hasCommentBody = (thread: Pick<CommentThread, "messages">) =>
  thread.messages.some(message => message.body.trim().length > 0)

export const isPendingCommentThread = (thread: Pick<CommentThread, "status" | "messages">) =>
  thread.status === "draft" && hasCommentBody(thread)

export const threadSummaryBody = (thread: Pick<CommentThread, "messages">) =>
  thread.messages.findLast(message => message.body.trim().length > 0)?.body.trim() ?? ""

/** Combine the anchored quote and non-empty thread messages for ACP submission or inspection. */
export function formatCommentThreadText(thread: Pick<CommentThread, "quote" | "messages">): string {
  const entries = thread.messages
    .map(message => ({ author: message.author, body: message.body.trim() }))
    .filter(message => message.body.length > 0)
  if (!entries.length) return thread.quote
  if (entries.length === 1 && entries[0]!.author === "user") {
    return `${thread.quote}\n\nComment:\n${entries[0]!.body}`
  }
  const lines = entries.map(message => `- ${message.author === "agent" ? "Agent" : "User"}: ${message.body}`).join("\n")
  return `${thread.quote}\n\nComments:\n${lines}`
}

/** Pasted text and comment threads share the same plugin, preview and plain-text encodings. */
export function textContentToBlocks(input: Omit<CommentNormalizationContext, "comment">, comment?: CommentAnchor): AgentInput["content"] {
  if (comment) {
    const context = { ...input, comment }
    if (comment.origin?.kind === "plugin") {
      const origin = getActiveCommentsSdk()?.resolveOrigin(comment.origin.originId)
      if (origin?.normalizeToLlmContent) return origin.normalizeToLlmContent(context)
    }
    const colon = comment.targetKey.lastIndexOf(":")
    const previewId = comment.previewId ?? (colon >= 0 ? comment.targetKey.slice(colon + 1) : undefined)
    const contribution = resolvePreviewContribution(previewId)
    if (contribution?.comments) return contribution.comments.normalizeToLlmContent(context)
  }
  const { uri, text, previewImage } = input
  const resource: AgentInput["content"][number] = { type: "resource", resource: { uri, mimeType: "text/plain", text } }
  return previewImage ? [resource, { type: "image", mimeType: previewImage.mimeType, data: previewImage.data }] : [resource]
}

export function commentThreadToBlocks(thread: CommentThread): AgentInput["content"] {
  const { uri, label, anchor, previewImage } = thread
  // A Git diff path can end with the name of an unrelated preview contribution.
  return textContentToBlocks({ uri, label, text: formatCommentThreadText(thread), previewImage }, anchor.origin?.kind === "git-diff" ? undefined : anchor)
}

export const commentThreadsToBlocks = (threads: readonly CommentThread[]): AgentInput["content"] =>
  threads.flatMap(commentThreadToBlocks)

/** Build the anchor, label, URI, and quoted source slice for a Markdown block comment thread. */
export function buildMarkdownBlockThreadInput(params: {
  target: PreviewCommentTarget
  source: string
  blocks: readonly { startLine: number; endLine: number }[]
  selection: LineCommentSelection
  body?: string
}): CreateCommentThreadInput {
  const { target, selection } = params
  const startLine = params.blocks[selection.startIndex]?.startLine ?? 1
  const endLine = params.blocks[selection.endIndex]?.endLine ?? startLine
  const range = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`
  const label = `${target.displayTitle} · ${range}`
  const excerpt = params.source.split(/\r\n|\r|\n/u).slice(startLine - 1, endLine).join("\n")
  return {
    sessionId: target.sessionId,
    label,
    uri: `deskfleet://comment/blocks/${encodeURIComponent(label)}`,
    quote: [`@@ ${target.filePath ?? target.displayTitle} (${range}) @@`, excerpt].join("\n"),
    body: params.body,
    anchor: {
      kind: "blocks",
      targetKey: target.targetKey,
      startIndex: selection.startIndex,
      endIndex: selection.endIndex,
      startLine,
      endLine,
      ...(target.window ? { origin: { kind: "preview", window: target.window } } : {}),
    },
  }
}

/** Build a foundation thread for selected source lines in CodeSourcePreview. */
export function buildSourceLineThreadInput(params: {
  target: PreviewCommentTarget
  lines: readonly { text: string }[]
  selection: LineCommentSelection
  body?: string
}): CreateCommentThreadInput {
  const { target, selection } = params
  const range = selection.startIndex === selection.endIndex
    ? `L${selection.startIndex + 1}`
    : `L${selection.startIndex + 1}-L${selection.endIndex + 1}`
  const label = `${target.displayTitle} · ${range}`
  const excerpt = params.lines.slice(selection.startIndex, selection.endIndex + 1).map(line => line.text.replace(/\r?\n$/u, "")).join("\n")
  return {
    sessionId: target.sessionId,
    label,
    uri: `deskfleet://comment/source/${encodeURIComponent(label)}`,
    quote: [`@@ ${target.filePath ?? target.displayTitle} (${range}) @@`, excerpt].join("\n"),
    body: params.body,
    anchor: {
      kind: "lines",
      targetKey: target.targetKey,
      startIndex: selection.startIndex,
      endIndex: selection.endIndex,
      ...(target.window ? { origin: { kind: "preview", window: target.window } } : {}),
    },
  }
}

/** Prefer an exact-range thread, then a covering thread for a single-index click. */
export function findIndexedThreadForSelection(
  threads: readonly CommentThread[],
  kind: "lines" | "blocks",
  selection: LineCommentSelection,
): CommentThread | undefined {
  const matched = threads.filter(thread => thread.anchor.kind === kind)
  const exact = matched.find(thread =>
    thread.anchor.kind === kind
    && thread.anchor.startIndex === selection.startIndex
    && thread.anchor.endIndex === selection.endIndex,
  )
  if (exact) return exact
  if (selection.startIndex !== selection.endIndex) return undefined
  return matched.find(thread =>
    thread.anchor.kind === kind
    && selection.startIndex >= thread.anchor.startIndex
    && selection.startIndex <= thread.anchor.endIndex,
  )
}
