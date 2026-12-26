import type { FileResourceRequest } from "@deskfleet/client/files"
import type { AgentInput } from "@deskfleet/protocol/agent"
import { defineKey } from "injeca"
import type { Component, ShallowRef } from "vue"
import type { CommentNormalizationContext } from "./comments.ts"
import type { OpenCustomWindowRequest } from "./windows.ts"
import type {
  MediaPreviewKind,
  PreviewCommentKind,
  PreviewCommentTarget,
  PreviewDescriptor,
  PreviewMode,
  PreviewSource,
} from "../services/preview.ts"

export interface ResourceWindowItem {
  request: FileResourceRequest
  title?: string
  source?: PreviewSource
}

export type PreviewWindowPayload =
  | { kind: "preview"; item: PreviewDescriptor }
  | { kind: "resource"; item: ResourceWindowItem }

export interface OpenPreviewWindowOptions {
  readonly reuseExisting?: boolean
  readonly target?: OpenCustomWindowRequest["target"]
}

/**
 * Props passed to a Preview plugin's viewer component by `PreviewViewer`.
 */
export interface PreviewViewerPluginProps {
  readonly mode: PreviewMode
  readonly title: string
  readonly text?: string
  readonly content?: string
  readonly data?: Uint8Array
  readonly mimeType?: string
  readonly filename?: string
  readonly loading?: boolean
  readonly commentTarget?: PreviewCommentTarget
  readonly commentMode?: boolean
}

/**
 * Format recognition metadata so DeskFleet can match files, MIME types, and view switchers.
 */
export interface PreviewFormatSpec {
  /** Plugin-owned fallback title when no explicit filename or title is present. */
  readonly defaultTitle: string | (() => string)
  /** Primary payload expected by `viewer` (`"text"` decodes UTF-8; `"url"` creates/passes a Blob or resource URL; `"binary"` passes raw `Uint8Array`). */
  readonly payload: "text" | "binary" | "url"
  readonly mediaKind?: MediaPreviewKind
  readonly mimes?: readonly string[]
  readonly mimePrefixes?: readonly string[]
  readonly extensions?: readonly string[]
  /** Include the raw `"source"` view alongside this preview view in `PreviewToolbar`'s segmented switcher. */
  readonly includeSourceView?: boolean
  /** Whether the viewer supports interactive pan/zoom gestures. */
  readonly pannable?: boolean
}

/**
 * Inline Markdown syntax handled by this Preview plugin (`false` when not inline-renderable in Markdown).
 */
export type PreviewMarkdownSpec =
  | false
  | {
      /** Fenced code block info strings (case-insensitive, e.g. `["mermaid"]`) rendered inline via `PreviewViewer`. */
      readonly codeLanguages: readonly string[]
    }

export type PreviewCommentNormalizationContext = CommentNormalizationContext

/**
 * Comment selection mode in `tab` previews and normalization into ACP `AgentInput["content"]` blocks
 * (`false` when this preview does not support inline commenting).
 */
export type PreviewCommentSpec =
  | false
  | {
      /** How comments are selected and anchored in `tab` mode (`"region"` canvas selection or `"lines"` range selection). */
      readonly selection: PreviewCommentKind
      /** How a selected comment attachment is normalized into LLM-consumable ACP `AgentInput["content"]` blocks. */
      readonly normalizeToLlmContent: (context: PreviewCommentNormalizationContext) => AgentInput["content"]
    }

/**
 * Preview format contribution registered on `previewSdkKey`.
 * A Preview plugin declares its `viewer`, `format` metadata, inline `markdown` syntax (or `false`),
 * and `comments` selection and ACP normalization behavior (or `false`).
 */
export interface PreviewContribution {
  readonly id: string
  readonly viewer: Component
  readonly format: PreviewFormatSpec
  readonly markdown: PreviewMarkdownSpec
  readonly comments: PreviewCommentSpec
}

export interface PreviewSdk {
  readonly contributions: Readonly<ShallowRef<readonly PreviewContribution[]>>
  registerPreview(contribution: PreviewContribution): () => void
  openPreview(item: PreviewDescriptor, options?: OpenPreviewWindowOptions): boolean
  openResource(item: ResourceWindowItem, options?: OpenPreviewWindowOptions): boolean
}

/**
 * Public UI SDK capability provided by the built-in `preview` system plugin (`visibility: "parent"`).
 */
export const previewSdkKey = defineKey<PreviewSdk>("deskfleet:ui:sdk:preview", {
  exclusive: true,
})
