<script lang="ts">
const messageCopySources = new WeakMap<Element, () => string>()

export function registerMessageCopyText(target: Element | { $el?: unknown } | null | undefined, getText: () => string): void {
  const el = target instanceof Element ? target : target?.$el instanceof Element ? target.$el : undefined
  if (el) messageCopySources.set(el, getText)
}
</script>

<script setup lang="ts">
import type { ApplicationEditAction } from "@deskfleet/client/application"
import { ArrowDown, Clipboard, Code2, Copy, CornerUpLeft, ExternalLink, FileText, Link2, Redo2, Scissors, Search, SquareCode, TextSelect, Undo2 } from "@lucide/vue"
import { computed, inject, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { sessionLoopbackLinkKey } from "../../services/web-preview.ts"
import UiContextMenu from "../common/UiContextMenu.vue"
import { UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"

type EditableElement = HTMLTextAreaElement | HTMLInputElement
interface EditableSnapshot { element: EditableElement; start: number; end: number; readOnly: boolean }
interface LinkSnapshot { element: HTMLAnchorElement; href: string; external: boolean }
interface ContextSnapshot {
  editable?: EditableSnapshot
  selectedText: string
  link?: LinkSnapshot
  codeText?: string
  messageText?: string
  composer?: HTMLTextAreaElement
  point: { x: number; y: number }
  returnFocusTo?: HTMLElement
  canWriteClipboard: boolean
}

const props = defineProps<{
  getContentElement: () => HTMLElement | undefined
  getPaneElement?: () => HTMLElement | undefined
  canScrollToBottom?: boolean
}>()
const emit = defineEmits<{ search: [initialQuery?: string]; scrollToBottom: [] }>()

const { t } = useI18n()
const client = usePlatformClient()
const openLoopbackLink = inject(sessionLoopbackLinkKey, undefined)
const snapshot = shallowRef<ContextSnapshot>({ selectedText: "", point: { x: 0, y: 0 }, canWriteClipboard: false })
let skipCloseFocus = false

const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "tel", "password"])

function targetElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : target instanceof Node ? target.parentElement : null
}

function resolveEditable(target: EventTarget | null): EditableSnapshot | undefined {
  const el = targetElement(target)?.closest<HTMLElement>("textarea, input") ?? null
  if (!(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) || el.disabled) return undefined
  if (el instanceof HTMLInputElement && !TEXT_INPUT_TYPES.has(el.type.toLowerCase())) return undefined
  return { element: el, start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length, readOnly: el.readOnly }
}

function findLink(target: EventTarget | null): LinkSnapshot | undefined {
  const anchor = targetElement(target)?.closest<HTMLAnchorElement>("a[href]")
  if (!anchor) return undefined
  const resource = anchor.dataset.resourceLink
  if (resource) return { element: anchor, href: resource, external: false }
  const rawHref = anchor.getAttribute("href")?.trim()
  if (!rawHref || rawHref === "#") return undefined
  return { element: anchor, href: anchor.href || rawHref, external: /^https?:/iu.test(rawHref) }
}

function findCodeText(target: EventTarget | null): string | undefined {
  const el = targetElement(target)
  const raw = el?.closest<HTMLElement>("[data-code-block]")?.querySelector<HTMLElement>("[data-code-copy]")?.dataset.codeCopy
  if (raw) return raw
  const pre = el?.closest("pre")
  const text = (pre?.querySelector("code") ?? pre)?.textContent?.replace(/\n$/u, "")
  return text || undefined
}

function findMessageCopyText(target: EventTarget | null): string | undefined {
  for (let node = targetElement(target); node; node = node.parentElement) {
    const getText = messageCopySources.get(node)
    if (getText) return getText() || undefined
  }
}

function findActiveComposer(): HTMLTextAreaElement | undefined {
  const textarea = props.getPaneElement?.()?.querySelector<HTMLTextAreaElement>("textarea[data-composer-input]")
  return textarea && !textarea.disabled && !textarea.readOnly ? textarea : undefined
}

function singleLineOf(text: string): string | undefined {
  const trimmed = text.trim()
  return trimmed && !/[\r\n]/u.test(trimmed) ? trimmed : undefined
}

function prepareMenu(event: Event): boolean | void {
  const editable = resolveEditable(event.target)
  // On hosts without native edit commands (e.g. Web), let the browser show its native input menu.
  if (editable && !client.application?.edit) return false
  const selectedText = editable ? editable.element.value.slice(editable.start, editable.end) : (window.getSelection()?.toString() ?? "")
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
  const point = event instanceof MouseEvent ? { x: event.clientX, y: event.clientY } : { x: 0, y: 0 }
  snapshot.value = {
    editable,
    selectedText,
    link: editable ? undefined : findLink(event.target),
    codeText: editable ? undefined : findCodeText(event.target),
    messageText: editable ? undefined : findMessageCopyText(event.target),
    composer: editable ? undefined : findActiveComposer(),
    point,
    returnFocusTo: editable?.element ?? active,
    canWriteClipboard: typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function",
  }
  skipCloseFocus = false
}

const isEditable = computed(() => !!snapshot.value.editable && !snapshot.value.editable.readOnly)
const hasSelection = computed(() => snapshot.value.selectedText.length > 0)
const canQuote = computed(() => !snapshot.value.editable && !!snapshot.value.selectedText.trim() && !!snapshot.value.composer)
const singleLineSelection = computed(() => singleLineOf(snapshot.value.selectedText))
const canInspect = computed(() => typeof client.application?.devtools?.inspect === "function")

function runEdit(action: ApplicationEditAction): void {
  const { editable } = snapshot.value
  const edit = client.application?.edit
  if (!editable || !edit) return
  skipCloseFocus = true
  editable.element.focus({ preventScroll: true })
  if (action === "cut" || action === "copy" || action === "paste") {
    editable.element.setSelectionRange(editable.start, editable.end)
  }
  void edit(action).catch(() => {})
}

async function copyText(text?: string): Promise<void> {
  if (text) await navigator.clipboard?.writeText?.(text).catch(() => {})
}

function copySelection(): void {
  if (snapshot.value.editable && client.application?.edit) runEdit("copy")
  else void copyText(snapshot.value.selectedText)
}

function quoteSelection(): void {
  const { composer, selectedText } = snapshot.value
  const raw = selectedText.trim()
  if (!composer || !raw || composer.disabled || composer.readOnly) return
  skipCloseFocus = true
  const quoted = `${raw.split(/\r?\n/u).map(line => `> ${line}`).join("\n")}\n\n`
  const prefix = !composer.value ? "" : composer.value.endsWith("\n\n") ? "" : composer.value.endsWith("\n") ? "\n" : "\n\n"
  const insertion = prefix + quoted
  const end = composer.value.length
  composer.focus({ preventScroll: true })
  composer.setSelectionRange(end, end)
  if (!document.execCommand?.("insertText", false, insertion)) {
    composer.setRangeText(insertion, end, end, "end")
    composer.dispatchEvent(new Event("input", { bubbles: true }))
  }
}

function selectAll(): void {
  if (snapshot.value.editable && client.application?.edit) {
    runEdit("selectAll")
    return
  }
  skipCloseFocus = true
  const content = props.getContentElement()
  if (content) window.getSelection()?.selectAllChildren(content)
}

function openLink(): void {
  const { link } = snapshot.value
  if (!link) return
  if (link.external) {
    if (openLoopbackLink?.(link.href)) {
      skipCloseFocus = true
      return
    }
    if (client.openExternal) void client.openExternal(link.href).catch(() => {})
    else window.open(link.href, "_blank", "noopener,noreferrer")
    return
  }
  skipCloseFocus = true
  link.element.click()
}

function searchInSession(): void {
  skipCloseFocus = true
  emit("search", singleLineSelection.value)
}

function inspectElement(): void {
  skipCloseFocus = true
  const { x, y } = snapshot.value.point
  void client.application?.devtools?.inspect?.({ x, y }).catch(() => {})
}

function closeFocus(event: Event): void {
  event.preventDefault()
  if (skipCloseFocus) { skipCloseFocus = false; return }
  const target = snapshot.value.returnFocusTo
  if (target?.isConnected && target !== document.body) target.focus({ preventScroll: true })
}
</script>

<template>
  <UiContextMenu
    :label="t('agent.paneContextMenu')"
    menu-class="w-52"
    trigger-class="relative flex min-h-0 min-w-0 flex-1"
    :touch-long-press="false"
    :before-open="prepareMenu"
    :close-auto-focus="closeFocus"
  >
    <slot />
    <template #menu>
      <UiMenuItem v-if="isEditable" :icon="Scissors" data-pane-action="cut" :disabled="!hasSelection" @select="runEdit('cut')">{{ t("agent.contextMenu.cut") }}</UiMenuItem>
      <UiMenuItem v-if="isEditable || hasSelection" :icon="Copy" data-pane-action="copy" :disabled="!hasSelection || (!snapshot.editable && !snapshot.canWriteClipboard)" @select="copySelection">{{ t("agent.contextMenu.copy") }}</UiMenuItem>
      <UiMenuItem v-if="isEditable" :icon="Clipboard" data-pane-action="paste" @select="runEdit('paste')">{{ t("agent.contextMenu.paste") }}</UiMenuItem>
      <UiMenuItem v-if="canQuote" :icon="CornerUpLeft" data-pane-action="quote" @select="quoteSelection">{{ t("agent.contextMenu.quoteSelection") }}</UiMenuItem>
      <UiMenuItem :icon="TextSelect" data-pane-action="select-all" @select="selectAll">{{ t("agent.contextMenu.selectAll") }}</UiMenuItem>
      <template v-if="isEditable">
        <UiMenuSeparator />
        <UiMenuItem :icon="Undo2" data-pane-action="undo" @select="runEdit('undo')">{{ t("agent.contextMenu.undo") }}</UiMenuItem>
        <UiMenuItem :icon="Redo2" data-pane-action="redo" @select="runEdit('redo')">{{ t("agent.contextMenu.redo") }}</UiMenuItem>
      </template>
      <template v-if="snapshot.link">
        <UiMenuSeparator />
        <UiMenuItem :icon="ExternalLink" data-pane-action="open-link" @select="openLink">{{ t("agent.contextMenu.openLink") }}</UiMenuItem>
        <UiMenuItem :icon="Link2" data-pane-action="copy-link" :disabled="!snapshot.canWriteClipboard" @select="copyText(snapshot.link.href)">{{ t("agent.contextMenu.copyLink") }}</UiMenuItem>
      </template>
      <template v-if="snapshot.codeText || snapshot.messageText">
        <UiMenuSeparator />
        <UiMenuItem v-if="snapshot.codeText" :icon="Code2" data-pane-action="copy-code" :disabled="!snapshot.canWriteClipboard" @select="copyText(snapshot.codeText)">{{ t("agent.contextMenu.copyCode") }}</UiMenuItem>
        <UiMenuItem v-if="snapshot.messageText" :icon="FileText" data-pane-action="copy-message" :disabled="!snapshot.canWriteClipboard" @select="copyText(snapshot.messageText)">{{ t("agent.contextMenu.copyMessage") }}</UiMenuItem>
      </template>
      <template v-if="!snapshot.editable">
        <UiMenuSeparator />
        <UiMenuItem :icon="Search" data-pane-action="search" @select="searchInSession">{{ t(singleLineSelection ? "agent.contextMenu.searchSelection" : "agent.contextMenu.search") }}</UiMenuItem>
        <UiMenuItem v-if="canScrollToBottom" :icon="ArrowDown" data-pane-action="scroll-to-bottom" @select="emit('scrollToBottom')">{{ t("agent.scrollToBottom") }}</UiMenuItem>
      </template>
      <template v-if="canInspect">
        <UiMenuSeparator />
        <UiMenuItem :icon="SquareCode" data-pane-action="inspect" @select="inspectElement">{{ t("agent.contextMenu.inspect") }}</UiMenuItem>
      </template>
    </template>
  </UiContextMenu>
</template>
