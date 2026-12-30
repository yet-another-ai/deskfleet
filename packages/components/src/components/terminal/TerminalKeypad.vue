<script setup lang="ts">
import { ChevronDown, ChevronUp, ClipboardPaste, X } from "@lucide/vue"
import { useIntervalFn, useTimeoutFn } from "@vueuse/core"
import type { Terminal } from "@xterm/xterm"
import { nextTick, onBeforeUnmount, ref, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import { isImeKeyEvent } from "../../services/ime.ts"
import { csiCursor, ctrlChar, encodeKey } from "./terminal-keys.ts"

export type ModifierState = "off" | "armed" | "locked"

interface KeySpec {
  id: string
  label: string
  ariaKey?: string
  repeatable?: boolean
}

const props = defineProps<{ terminal: Terminal }>()
const { t } = useI18n()

const ctrl = ref<ModifierState>("off")
const alt = ref<ModifierState>("off")
const expanded = ref(false)
const pasteOpen = ref(false)
const pasteDraft = ref("")
const pasteInput = useTemplateRef<HTMLTextAreaElement>("pasteInput")
const activeRepeatKey = ref<string | null>(null)
let repeated = false
let sendingVirtualKey = false

const leadKeys: KeySpec[] = [
  { id: "Escape", label: "Esc", ariaKey: "terminal.keyEsc" },
  { id: "Tab", label: "Tab", ariaKey: "terminal.keyTab" },
]
const arrowKeys: KeySpec[] = [
  { id: "ArrowLeft", label: "←", ariaKey: "terminal.keyLeft", repeatable: true },
  { id: "ArrowDown", label: "↓", ariaKey: "terminal.keyDown", repeatable: true },
  { id: "ArrowUp", label: "↑", ariaKey: "terminal.keyUp", repeatable: true },
  { id: "ArrowRight", label: "→", ariaKey: "terminal.keyRight", repeatable: true },
]
const navAndSymbolKeys: KeySpec[] = [
  { id: "Home", label: "Home", ariaKey: "terminal.keyHome" },
  { id: "End", label: "End", ariaKey: "terminal.keyEnd" },
  { id: "PageUp", label: "PgUp", ariaKey: "terminal.keyPgUp", repeatable: true },
  { id: "PageDown", label: "PgDn", ariaKey: "terminal.keyPgDn", repeatable: true },
  { id: "|", label: "|" },
  { id: "/", label: "/" },
  { id: "-", label: "-" },
  { id: "~", label: "~" },
  { id: "_", label: "_" },
  { id: "*", label: "*" },
]
const functionKeys: KeySpec[] = Array.from({ length: 12 }, (_, index) => {
  const label = `F${index + 1}`
  return { id: label, label }
})

function consumeArmedModifiers(): void {
  if (ctrl.value === "armed") ctrl.value = "off"
  if (alt.value === "armed") alt.value = "off"
}

function sendKey(keyId: string): void {
  const sequence = encodeKey(keyId, ctrl.value !== "off", alt.value !== "off", props.terminal.modes.applicationCursorKeysMode)
  consumeArmedModifiers()
  sendingVirtualKey = true
  try {
    props.terminal.input(sequence)
  } finally {
    sendingVirtualKey = false
  }
  props.terminal.focus()
}

function transformInput(data: string): string {
  if (sendingVirtualKey || !data || (ctrl.value === "off" && alt.value === "off")) return data
  const ctrlActive = ctrl.value !== "off"
  const altActive = alt.value !== "off"
  const cursorMatch = /^\x1b[\[O]([ABCDHF])$/u.exec(data)
  if (cursorMatch) {
    consumeArmedModifiers()
    return csiCursor(cursorMatch[1]!, ctrlActive, altActive, props.terminal.modes.applicationCursorKeysMode)
  }
  // Ignore multi-character payloads (paste, swipe/autocorrect words, IME commits) and non-ASCII input.
  if (data.length !== 1 || data.charCodeAt(0) > 0x7f) return data
  const modified = ctrlActive ? ctrlChar(data) : data
  if (!altActive && modified === data) return data
  consumeArmedModifiers()
  return `${altActive ? "\x1b" : ""}${modified}`
}

function toggleModifier(kind: "ctrl" | "alt"): void {
  const target = kind === "ctrl" ? ctrl : alt
  target.value = target.value === "off" ? "armed" : target.value === "armed" ? "locked" : "off"
  props.terminal.focus()
}

const { pause: pauseRepeat, resume: resumeRepeat } = useIntervalFn(() => {
  if (activeRepeatKey.value) sendKey(activeRepeatKey.value)
}, 65, { immediate: false })

const { start: startRepeatDelay, stop: stopRepeatDelay } = useTimeoutFn(() => {
  if (!activeRepeatKey.value) return
  repeated = true
  sendKey(activeRepeatKey.value)
  resumeRepeat()
}, 400, { immediate: false })

function stopRepeat(): void {
  stopRepeatDelay()
  pauseRepeat()
  activeRepeatKey.value = null
}

function onKeyPointerDown(key: KeySpec, event: PointerEvent): void {
  event.preventDefault()
  stopRepeat()
  repeated = false
  if (key.repeatable && event.button === 0) {
    activeRepeatKey.value = key.id
    startRepeatDelay()
  }
}

function onKeyClick(key: KeySpec): void {
  const wasRepeated = repeated
  repeated = false
  stopRepeat()
  if (!wasRepeated) sendKey(key.id)
}

function sendPaste(text: string): void {
  if (!text) return
  sendingVirtualKey = true
  try {
    props.terminal.paste(text)
  } finally {
    sendingVirtualKey = false
  }
  props.terminal.focus()
}

function closePasteFallback(refocus = true): void {
  pasteOpen.value = false
  pasteDraft.value = ""
  if (refocus) props.terminal.focus()
}

async function onPasteClick(): Promise<void> {
  if (pasteOpen.value) {
    closePasteFallback()
    return
  }
  if (typeof navigator.clipboard?.readText === "function") {
    try {
      const text = await navigator.clipboard.readText()
      if (text) sendPaste(text)
      else props.terminal.focus()
      return
    } catch {
      // Fall through to the manual paste input when clipboard reads are denied or unavailable.
    }
  }
  pasteDraft.value = ""
  pasteOpen.value = true
  await nextTick()
  pasteInput.value?.focus()
}

function onFallbackPaste(event: ClipboardEvent): void {
  const text = event.clipboardData?.getData("text")
  if (!text) return
  event.preventDefault()
  closePasteFallback(false)
  sendPaste(text)
}

function submitPasteDraft(): void {
  const text = pasteDraft.value
  closePasteFallback(false)
  if (text) sendPaste(text)
}

function onPasteKeydown(event: KeyboardEvent): void {
  if (isImeKeyEvent(event)) return
  if (event.key === "Escape") {
    event.preventDefault()
    event.stopPropagation()
    closePasteFallback()
    return
  }
  if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
    event.preventDefault()
    submitPasteDraft()
  }
}

function onKeypadPointerDown(event: PointerEvent): void {
  event.stopPropagation()
  const target = event.target
  if (target instanceof Element && target.closest("textarea, input")) return
  event.preventDefault()
}

function reset(): void {
  stopRepeat()
  repeated = false
  ctrl.value = "off"
  alt.value = "off"
  pasteOpen.value = false
  pasteDraft.value = ""
}

onBeforeUnmount(stopRepeat)
defineExpose({ transformInput, reset })
</script>

<template>
  <div
    role="toolbar"
    :aria-label="t('terminal.keypad')"
    data-terminal-keypad
    class="flex shrink-0 select-none flex-col gap-1 border-t border-ui-border bg-ui-surface px-1.5 py-1 text-xs text-ui-text"
    @pointerdown="onKeypadPointerDown"
  >
    <div v-if="expanded" data-terminal-keypad-expanded class="flex flex-col gap-1 pb-0.5">
      <div class="grid grid-cols-5 gap-1 sm:grid-cols-10">
        <button
          v-for="key in navAndSymbolKeys"
          :key="key.id"
          type="button"
          :data-key="key.id"
          :aria-label="key.ariaKey ? t(key.ariaKey) : key.label"
          class="inline-flex h-7 items-center justify-center rounded border border-ui-border bg-ui-canvas px-1 font-mono text-[11px] text-ui-text ui-motion hover:bg-ui-hover active:bg-ui-active"
          @pointerdown="onKeyPointerDown(key, $event)"
          @pointerup="stopRepeat"
          @pointercancel="stopRepeat"
          @pointerleave="stopRepeat"
          @mousedown.prevent
          @click="onKeyClick(key)"
        >{{ key.label }}</button>
      </div>
      <div class="grid grid-cols-6 gap-1 sm:grid-cols-12">
        <button
          v-for="key in functionKeys"
          :key="key.id"
          type="button"
          :data-key="key.id"
          :aria-label="key.label"
          class="inline-flex h-6 items-center justify-center rounded border border-ui-border bg-ui-canvas px-1 font-mono text-[11px] text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text active:bg-ui-active"
          @pointerdown="onKeyPointerDown(key, $event)"
          @mousedown.prevent
          @click="onKeyClick(key)"
        >{{ key.label }}</button>
      </div>
    </div>

    <div v-if="pasteOpen" data-keypad-paste-fallback class="flex items-center gap-1 pb-0.5 select-text">
      <textarea
        ref="pasteInput"
        v-model="pasteDraft"
        rows="1"
        :aria-label="t('terminal.pasteFallbackPlaceholder')"
        :placeholder="t('terminal.pasteFallbackPlaceholder')"
        class="h-7 min-w-0 flex-1 resize-none rounded border border-ui-border bg-ui-canvas px-2 py-1 font-mono text-xs text-ui-text outline-none focus:border-ui-accent"
        @paste="onFallbackPaste"
        @keydown="onPasteKeydown"
      />
      <button
        type="button"
        data-keypad-paste-submit
        class="ui-button h-7 shrink-0 px-2 text-xs disabled:opacity-40"
        :disabled="!pasteDraft"
        @click="submitPasteDraft"
      >{{ t('terminal.paste') }}</button>
      <button
        type="button"
        data-keypad-paste-close
        class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-ui-border bg-ui-canvas text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text"
        :aria-label="t('common.close')"
        @click="closePasteFallback()"
      ><X :size="14" aria-hidden="true" /></button>
    </div>

    <div class="grid grid-cols-10 gap-1">
      <button
        v-for="key in leadKeys"
        :key="key.id"
        type="button"
        :data-key="key.id"
        :aria-label="key.ariaKey ? t(key.ariaKey) : key.label"
        class="inline-flex h-7 items-center justify-center rounded border border-ui-border bg-ui-canvas px-0.5 font-mono text-[11px] font-medium text-ui-text ui-motion hover:bg-ui-hover active:bg-ui-active"
        @pointerdown="onKeyPointerDown(key, $event)"
        @mousedown.prevent
        @click="onKeyClick(key)"
      >{{ key.label }}</button>

      <button
        v-for="mod in ([['ctrl', 'Ctrl', ctrl, 'terminal.keyCtrl'], ['alt', 'Alt', alt, 'terminal.keyAlt']] as const)"
        :key="mod[0]"
        type="button"
        :data-modifier="mod[0]"
        :data-modifier-state="mod[2]"
        :aria-label="t(mod[3])"
        :aria-pressed="mod[2] !== 'off'"
        class="relative inline-flex h-7 items-center justify-center rounded border px-0.5 font-mono text-[11px] font-medium ui-motion"
        :class="mod[2] === 'locked'
          ? 'border-ui-accent bg-ui-accent text-white'
          : mod[2] === 'armed'
            ? 'border-ui-accent bg-ui-accent/15 text-ui-accent hover:bg-ui-accent/25'
            : 'border-ui-border bg-ui-canvas text-ui-text hover:bg-ui-hover active:bg-ui-active'"
        @pointerdown.prevent
        @mousedown.prevent
        @click="toggleModifier(mod[0])"
      >
        {{ mod[1] }}
        <span
          v-if="mod[2] !== 'off'"
          aria-hidden="true"
          class="absolute right-1 top-1 h-1 w-1 rounded-full"
          :class="mod[2] === 'locked' ? 'bg-current' : 'bg-ui-accent'"
        />
      </button>

      <button
        v-for="key in arrowKeys"
        :key="key.id"
        type="button"
        :data-key="key.id"
        :aria-label="key.ariaKey ? t(key.ariaKey) : key.label"
        class="inline-flex h-7 items-center justify-center rounded border border-ui-border bg-ui-canvas px-0.5 font-mono text-xs font-medium text-ui-text ui-motion hover:bg-ui-hover active:bg-ui-active"
        @pointerdown="onKeyPointerDown(key, $event)"
        @pointerup="stopRepeat"
        @pointercancel="stopRepeat"
        @pointerleave="stopRepeat"
        @mousedown.prevent
        @click="onKeyClick(key)"
      >{{ key.label }}</button>

      <button
        type="button"
        data-keypad-paste
        :aria-label="t('terminal.paste')"
        :title="t('terminal.paste')"
        class="inline-flex h-7 items-center justify-center rounded border ui-motion"
        :class="pasteOpen ? 'border-ui-accent/60 ui-nav-active' : 'border-ui-border bg-ui-canvas text-ui-text hover:bg-ui-hover active:bg-ui-active'"
        @pointerdown.prevent
        @mousedown.prevent
        @click="onPasteClick"
      ><ClipboardPaste :size="14" aria-hidden="true" /></button>

      <button
        type="button"
        data-keypad-expand
        :aria-expanded="expanded"
        :aria-label="t(expanded ? 'terminal.keypadCollapse' : 'terminal.keypadExpand')"
        :title="t(expanded ? 'terminal.keypadCollapse' : 'terminal.keypadExpand')"
        class="inline-flex h-7 items-center justify-center rounded border ui-motion"
        :class="expanded ? 'border-ui-accent/60 ui-nav-active' : 'border-ui-border bg-ui-canvas text-ui-text-muted hover:bg-ui-hover hover:text-ui-text active:bg-ui-active'"
        @pointerdown.prevent
        @mousedown.prevent
        @click="expanded = !expanded; props.terminal.focus?.()"
      ><component :is="expanded ? ChevronDown : ChevronUp" :size="14" aria-hidden="true" /></button>
    </div>
  </div>
</template>
