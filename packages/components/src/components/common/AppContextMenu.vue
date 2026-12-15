<script setup lang="ts">
import { Clipboard, Copy, ExternalLink, Link2, Redo2, Scissors, SquareCode, TextSelect, Undo2 } from "@lucide/vue"
import { useI18n } from "vue-i18n"
import { useTextContextMenu } from "../../composables/useTextContextMenu.ts"
import UiContextMenu from "./UiContextMenu.vue"
import { copyClipboardText, UiMenuItem, UiMenuSeparator } from "./ui-menu.ts"

const { t } = useI18n()
const { snapshot, isEditable, hasSelection, canInspect, prepare, runEdit, copySelection, selectAll, openLink, inspectElement, closeFocus } = useTextContextMenu()

function prepareMenu(event: Event): boolean | void {
  const next = prepare(event)
  if (!next) return false
  const hasEditableActions = Boolean(next.editable && !next.editable.readOnly)
  if (!hasEditableActions && !next.selectedText && !next.link && !canInspect.value) return false
}
</script>

<template>
  <UiContextMenu
    :label="t('contextMenu.pageActions')"
    menu-class="w-48"
    trigger-class="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-clip"
    :touch-long-press="false"
    :before-open="prepareMenu"
    :close-auto-focus="closeFocus"
  >
    <slot />
    <template #menu>
      <UiMenuItem v-if="isEditable" :icon="Scissors" data-app-menu-action="cut" :disabled="!hasSelection" @select="runEdit('cut')">{{ t("agent.contextMenu.cut") }}</UiMenuItem>
      <UiMenuItem v-if="isEditable || hasSelection" :icon="Copy" data-app-menu-action="copy" :disabled="!hasSelection || (!snapshot.editable && !snapshot.canWriteClipboard)" @select="copySelection">{{ t("agent.contextMenu.copy") }}</UiMenuItem>
      <UiMenuItem v-if="isEditable" :icon="Clipboard" data-app-menu-action="paste" @select="runEdit('paste')">{{ t("agent.contextMenu.paste") }}</UiMenuItem>
      <UiMenuItem v-if="isEditable" :icon="TextSelect" data-app-menu-action="select-all" @select="selectAll()">{{ t("agent.contextMenu.selectAll") }}</UiMenuItem>
      <template v-if="isEditable">
        <UiMenuSeparator />
        <UiMenuItem :icon="Undo2" data-app-menu-action="undo" @select="runEdit('undo')">{{ t("agent.contextMenu.undo") }}</UiMenuItem>
        <UiMenuItem :icon="Redo2" data-app-menu-action="redo" @select="runEdit('redo')">{{ t("agent.contextMenu.redo") }}</UiMenuItem>
      </template>
      <template v-if="snapshot.link">
        <UiMenuSeparator v-if="isEditable || hasSelection" />
        <UiMenuItem :icon="ExternalLink" data-app-menu-action="open-link" @select="openLink()">{{ t("agent.contextMenu.openLink") }}</UiMenuItem>
        <UiMenuItem :icon="Link2" data-app-menu-action="copy-link" :disabled="!snapshot.canWriteClipboard" @select="copyClipboardText(snapshot.link.href)">{{ t("agent.contextMenu.copyLink") }}</UiMenuItem>
      </template>
      <template v-if="canInspect">
        <UiMenuSeparator v-if="isEditable || hasSelection || snapshot.link" />
        <UiMenuItem :icon="SquareCode" data-app-menu-action="inspect" @select="inspectElement">{{ t("agent.contextMenu.inspect") }}</UiMenuItem>
      </template>
    </template>
  </UiContextMenu>
</template>
