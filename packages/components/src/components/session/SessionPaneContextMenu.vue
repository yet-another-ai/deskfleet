<script lang="ts">
const messageCopySources = new WeakMap<Element, () => string>()

export function registerMessageCopyText(target: Element | { $el?: unknown } | null | undefined, getText: () => string): void {
  const el = target instanceof Element ? target : target?.$el instanceof Element ? target.$el : undefined
  if (el) messageCopySources.set(el, getText)
}
</script>

<script setup lang="ts">
import { ArrowDown, Clipboard, Code2, Copy, CornerUpLeft, ExternalLink, FileText, Link2, Redo2, Scissors, Search, SquareCode, TextSelect, Undo2 } from "@lucide/vue"
import { computed, inject, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import { useTextContextMenu } from "../../composables/useTextContextMenu.ts"
import { sessionConversationLinkKey } from "../../services/preview.ts"
import {
  findActiveComposer,
  quoteTextIntoComposer,
  singleLineSelectionText,
  targetElement,
} from "../../services/session-selection.ts"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"

const props = defineProps<{
  getContentElement: () => HTMLElement | undefined
  getPaneElement?: () => HTMLElement | undefined
  canScrollToBottom?: boolean
}>()
const emit = defineEmits<{ search: [initialQuery?: string]; scrollToBottom: [] }>()

const { t } = useI18n()
const openLoopbackLink = inject(sessionConversationLinkKey, undefined)
const { snapshot, isEditable, hasSelection, canInspect, prepare, runEdit, copySelection, selectAll, openLink, inspectElement, closeFocus, skipNextCloseFocus } = useTextContextMenu()
const pane = shallowRef<{ codeText?: string; messageText?: string; composer?: HTMLTextAreaElement }>({})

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

function prepareMenu(event: Event): boolean | void {
  const next = prepare(event)
  if (!next) return false
  pane.value = next.editable
    ? {}
    : {
        codeText: findCodeText(event.target),
        messageText: findMessageCopyText(event.target),
        composer: findActiveComposer(props.getPaneElement?.()),
      }
}

const canQuote = computed(() => Boolean(!snapshot.value.editable && snapshot.value.selectedText.trim() && pane.value.composer))
const singleLineSelection = computed(() => singleLineSelectionText(snapshot.value.selectedText))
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
      <UiMenuItem v-if="canQuote" :icon="CornerUpLeft" data-pane-action="quote" @select="() => { if (quoteTextIntoComposer(pane.composer, snapshot.selectedText)) skipNextCloseFocus() }">{{ t("agent.contextMenu.quoteSelection") }}</UiMenuItem>
      <UiMenuItem :icon="TextSelect" data-pane-action="select-all" @select="selectAll(getContentElement())">{{ t("agent.contextMenu.selectAll") }}</UiMenuItem>
      <template v-if="isEditable">
        <UiMenuSeparator />
        <UiMenuItem :icon="Undo2" data-pane-action="undo" @select="runEdit('undo')">{{ t("agent.contextMenu.undo") }}</UiMenuItem>
        <UiMenuItem :icon="Redo2" data-pane-action="redo" @select="runEdit('redo')">{{ t("agent.contextMenu.redo") }}</UiMenuItem>
      </template>
      <template v-if="snapshot.link">
        <UiMenuSeparator />
        <UiMenuItem :icon="ExternalLink" data-pane-action="open-link" @select="openLink(openLoopbackLink)">{{ t("agent.contextMenu.openLink") }}</UiMenuItem>
        <UiMenuItem :icon="Link2" data-pane-action="copy-link" :disabled="!snapshot.canWriteClipboard" @select="copyClipboardText(snapshot.link.href)">{{ t("agent.contextMenu.copyLink") }}</UiMenuItem>
      </template>
      <template v-if="pane.codeText || pane.messageText">
        <UiMenuSeparator />
        <UiMenuItem v-if="pane.codeText" :icon="Code2" data-pane-action="copy-code" :disabled="!snapshot.canWriteClipboard" @select="copyClipboardText(pane.codeText)">{{ t("agent.contextMenu.copyCode") }}</UiMenuItem>
        <UiMenuItem v-if="pane.messageText" :icon="FileText" data-pane-action="copy-message" :disabled="!snapshot.canWriteClipboard" @select="copyClipboardText(pane.messageText)">{{ t("agent.contextMenu.copyMessage") }}</UiMenuItem>
      </template>
      <template v-if="!snapshot.editable">
        <UiMenuSeparator />
        <UiMenuItem :icon="Search" data-pane-action="search" @select="() => { skipNextCloseFocus(); emit('search', singleLineSelection) }">{{ t(singleLineSelection ? "agent.contextMenu.searchSelection" : "agent.contextMenu.search") }}</UiMenuItem>
        <UiMenuItem v-if="canScrollToBottom" :icon="ArrowDown" data-pane-action="scroll-to-bottom" @select="emit('scrollToBottom')">{{ t("agent.scrollToBottom") }}</UiMenuItem>
      </template>
      <template v-if="canInspect">
        <UiMenuSeparator />
        <UiMenuItem :icon="SquareCode" data-pane-action="inspect" @select="inspectElement">{{ t("agent.contextMenu.inspect") }}</UiMenuItem>
      </template>
    </template>
  </UiContextMenu>
</template>
