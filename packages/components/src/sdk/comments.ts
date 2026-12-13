import type { AgentInput } from "@deskfleet/protocol/agent"
import { defineKey } from "injeca"
import type { ShallowRef } from "vue"
import type { CommentAnchor, CommentPreviewImage } from "../services/composer-attachments.ts"

export interface CommentNormalizationContext {
  readonly uri: string
  readonly text: string
  readonly label?: string
  readonly comment: CommentAnchor
  readonly previewImage?: CommentPreviewImage
}

export interface CommentOriginLocateContext {
  readonly sessionId: string | undefined
  readonly attachmentId: string
  readonly comment: CommentAnchor
  readonly params: Readonly<Record<string, unknown>>
}

/**
 * Custom comment origin registered on `commentsSdkKey` by a UI or window plugin
 * (e.g. `"web-preview"`), handling reverse navigation from composer chips and
 * optional multimodal ACP content normalization on submission.
 */
export interface CommentOriginContribution {
  readonly id: string
  locate?(context: CommentOriginLocateContext): boolean
  normalizeToLlmContent?(context: CommentNormalizationContext): AgentInput["content"]
}

export interface CommentsSdk {
  readonly origins: Readonly<ShallowRef<readonly CommentOriginContribution[]>>
  registerOrigin(contribution: CommentOriginContribution): () => void
  resolveOrigin(originId: string | undefined | null): CommentOriginContribution | undefined
}

export const commentsSdkKey = defineKey<CommentsSdk>("deskfleet:ui:sdk:comments", {
  exclusive: true,
})
