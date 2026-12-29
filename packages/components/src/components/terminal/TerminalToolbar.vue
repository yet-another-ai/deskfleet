<script setup lang="ts">
import { vSpring } from "../../directives/spring.ts"
import { Check, Copy, Download, Keyboard, Search, TextSelect, X } from "@lucide/vue"
import { useMediaQuery, useTimeoutFn } from "@vueuse/core"
import type { Terminal } from "@xterm/xterm"
import { computed, onBeforeUnmount, ref, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import UiDropdownMenu from "../common/UiDropdownMenu.vue"
import { UiMenuItem } from "../common/ui-menu.ts"
import TerminalKeypad from "./TerminalKeypad.vue"
import TerminalSearch from "./TerminalSearch.vue"
import { useTerminalAddons } from "./useTerminalAddons.ts"

const props = withDefaults(defineProps<{ terminal: Terminal; interactive: boolean; writable?: boolean; textSelectOpen?: boolean }>(), { writable: undefined })
const emit = defineEmits<{ toggleTextSelect: [] }>()
const { t } = useI18n()
const search = useTemplateRef<InstanceType<typeof TerminalSearch>>("search")
const keypad = useTemplateRef<InstanceType<typeof TerminalKeypad>>("keypad")
const coarsePointer = useMediaQuery("(any-pointer: coarse)")
const keypadOpen = ref<boolean>()
const canWrite = computed(() => props.writable ?? props.interactive)
const showKeypad = computed(() => canWrite.value && (keypadOpen.value ?? coarsePointer.value))
const { progress, pendingClipboard, serialize, reset: resetAddons } = useTerminalAddons(props.terminal, () => props.interactive)
const isSupported = typeof navigator.clipboard?.writeText === "function"
const copied = ref(false)
const { start: scheduleCopiedReset, stop: cancelCopiedReset } = useTimeoutFn(() => { copied.value = false }, 1500, { immediate: false })
const hasSelection = ref(false)
const selection = props.terminal.onSelectionChange(() => { hasSelection.value = props.terminal.hasSelection() })
const error = ref(false)
let downloadUrl: string | undefined
const progressLabel = computed(() => {
  switch (progress.value.state) {
    case 1: return t("terminal.progressRunning", { value: progress.value.value })
    case 2: return t("terminal.progressError", { value: progress.value.value })
    case 3: return t("terminal.progressIndeterminate")
    case 4: return t("terminal.progressPaused", { value: progress.value.value })
    default: return ""
  }
})

async function copyText(value: string, requested = false): Promise<void> {
  cancelCopiedReset()
  copied.value = false
  error.value = false
  try {
    // Preserve write failures so the user can retry a requested copy.
    await navigator.clipboard.writeText(value)
    copied.value = true
    scheduleCopiedReset()
    if (requested && pendingClipboard.value === value) pendingClipboard.value = null
  } catch { error.value = true }
}

function download(format: "ansi" | "html"): void {
  const content = serialize(format)
  if (downloadUrl) URL.revokeObjectURL(downloadUrl)
  downloadUrl = URL.createObjectURL(new Blob([content], { type: format === "html" ? "text/html;charset=utf-8" : "text/plain;charset=utf-8" }))
  const link = document.createElement("a")
  link.href = downloadUrl
  link.download = `terminal-${new Date().toISOString().replaceAll(":", "-")}.${format === "html" ? "html" : "ans"}`
  link.click()
}

function toggleKeypad(): void {
  keypadOpen.value = !showKeypad.value
  if (!coarsePointer.value || document.activeElement === props.terminal.textarea) props.terminal.focus?.()
}

function reset(): void {
  resetAddons()
  search.value?.reset()
  keypad.value?.reset()
  error.value = false
  copied.value = false
  cancelCopiedReset()
  hasSelection.value = false
}
onBeforeUnmount(() => {
  selection.dispose()
  if (downloadUrl) URL.revokeObjectURL(downloadUrl)
})
defineExpose({
  openSearch: () => search.value?.open(),
  searchOpen: computed(() => search.value?.isOpen ?? false),
  transformInput: (data: string) => keypad.value ? keypad.value.transformInput(data) : data,
  reset,
})
</script>

<template>
  <TerminalSearch ref="search" :terminal="terminal" class="absolute right-2 top-2 z-30" style="max-width: calc(100% - 1rem)" />
  <div v-if="pendingClipboard !== null" class="flex min-w-0 shrink-0 items-center gap-2 border-t border-ui-border bg-ui-surface px-2 py-1 text-xs text-ui-text" role="status">
    <span class="shrink-0">{{ t('terminal.clipboardRequest') }}</span>
    <span class="min-w-0 flex-1 truncate font-mono" :title="pendingClipboard">{{ pendingClipboard }}</span>
    <button type="button" class="ui-button h-6 shrink-0 px-2 text-xs" :disabled="!isSupported" @click="copyText(pendingClipboard!, true)">{{ t('terminal.copyRequested') }}</button>
    <button type="button" class="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded ui-motion hover:bg-ui-hover" :aria-label="t('terminal.dismissClipboard')" @click="pendingClipboard = null"><X :size="13" aria-hidden="true" /></button>
  </div>
  <TerminalKeypad v-if="showKeypad" ref="keypad" :terminal="terminal" />
  <div class="flex h-7 min-w-0 shrink-0 items-center gap-1 border-t border-ui-border bg-ui-surface px-1.5 text-ui-text-muted" data-terminal-toolbar @pointerdown.prevent>
    <div class="flex min-w-0 flex-1 items-center gap-2 px-1 text-[11px]">
      <template v-if="progress.state !== 0">
        <div
          role="progressbar"
          :aria-label="progressLabel"
          :aria-valuenow="progress.state === 3 ? undefined : progress.value"
          :aria-valuemin="0"
          :aria-valuemax="100"
          class="h-1 w-16 shrink-0 overflow-hidden rounded bg-ui-hover"
        ><div
          class="ui-meter-fill rounded"
          :class="[progress.state === 2 ? 'bg-ui-danger' : progress.state === 4 ? 'bg-ui-warning' : 'bg-ui-accent', progress.state === 3 && 'ui-meter-indeterminate']"
          v-spring.enter="{ width: `${progress.state === 3 ? 40 : progress.value}%` }"
        /></div>
        <span class="truncate" :title="progressLabel">{{ progressLabel }}</span>
      </template>
      <span v-if="error" role="alert" class="truncate text-ui-danger">{{ t('terminal.copyFailed') }}</span>
    </div>
    <button
      v-if="canWrite"
      type="button"
      class="inline-flex h-6 w-7 shrink-0 items-center justify-center rounded ui-motion"
      :class="showKeypad ? 'ui-nav-active' : 'hover:bg-ui-hover hover:text-ui-text'"
      :aria-label="t('terminal.keypadToggle')"
      :title="t('terminal.keypadToggle')"
      :aria-pressed="showKeypad"
      data-terminal-keypad-toggle
      @pointerdown.prevent
      @mousedown.prevent
      @click="toggleKeypad"
    ><Keyboard :size="14" aria-hidden="true" /></button>
    <button
      type="button"
      class="inline-flex h-6 w-7 shrink-0 items-center justify-center rounded ui-motion"
      :class="textSelectOpen ? 'ui-nav-active' : 'hover:bg-ui-hover hover:text-ui-text'"
      :aria-label="t('terminal.textSelectToggle')"
      :title="t('terminal.textSelectToggle')"
      :aria-pressed="Boolean(textSelectOpen)"
      data-terminal-text-select-toggle
      @click="emit('toggleTextSelect')"
    ><TextSelect :size="14" aria-hidden="true" /></button>
    <button type="button" class="inline-flex h-6 w-7 shrink-0 items-center justify-center rounded ui-motion hover:bg-ui-hover hover:text-ui-text" :aria-label="t('terminal.searchLabel')" :title="t('terminal.searchShortcut')" @click="search?.open()"><Search :size="14" aria-hidden="true" /></button>
    <button type="button" class="inline-flex h-6 w-7 shrink-0 items-center justify-center rounded ui-motion hover:bg-ui-hover hover:text-ui-text disabled:opacity-40" :aria-label="t('terminal.copySelection')" :title="t('terminal.copySelection')" :disabled="!hasSelection || !isSupported" @click="copyText(terminal.getSelection())"><component :is="copied ? Check : Copy" :size="14" aria-hidden="true" /></button>
    <UiDropdownMenu :label="t('terminal.exportBuffer')" :title="t('terminal.exportBuffer')" trigger-class="inline-flex h-6 w-7 shrink-0 items-center justify-center rounded ui-motion hover:bg-ui-hover hover:text-ui-text" side="top" align="end" menu-class="min-w-48">
      <template #trigger><Download :size="14" aria-hidden="true" /></template>
      <UiMenuItem @select="download('ansi')">{{ t("terminal.exportAnsi") }}</UiMenuItem>
      <UiMenuItem @select="download('html')">{{ t("terminal.exportHtml") }}</UiMenuItem>
    </UiDropdownMenu>
  </div>
</template>
