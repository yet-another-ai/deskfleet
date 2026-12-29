<script setup lang="ts">
import { Code, Keyboard, Lock, MousePointer2, Touchpad, X } from "@lucide/vue"
import { useEventListener } from "@vueuse/core"
import { computed, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { DesktopInputMessage } from "@deskfleet/client/desktop-input"
import type { DesktopPointerMode } from "../../composables/useDesktopTouch.ts"
import { stageViewportInset } from "../../composables/useFloatingToolbar.ts"
import UiButton from "../common/UiButton.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import { sendDesktopKey, sendDesktopText, textKey } from "./mobile-keyboard.ts"

export interface RemoteTextInputFocusEvent {
  id: number
  focused: boolean
  secure: boolean
  activated?: boolean
}

const props = withDefaults(defineProps<{
  enabled: boolean
  stage: HTMLElement | null
  platform: string
  send: (message: DesktopInputMessage) => boolean
  textInputFocus?: RemoteTextInputFocusEvent | null
  autoKeyboard?: boolean
}>(), {
  textInputFocus: null,
  autoKeyboard: true,
})
const mode = defineModel<DesktopPointerMode>({ required: true })
const { t } = useI18n()
const editor = useTemplateRef<HTMLTextAreaElement>("editor")
const hacker = ref(false)
const keyboard = ref(false)
const inputBarOpen = ref(false)
const secureInput = ref(false)
const hasComposingText = ref(false)
const hardwareKeyboard = ref(false)
const terminalPaste = ref(false)
const modifiers = ref<string[]>([])
const viewportInset = ref(0)
let composing = false
let remoteFocused = false
let remoteSecure = false
let dismissed = false
let autoOpened = false
/** True after a stage pointerdown while the input bar is open; cleared after the turn if unused. */
let stagePointerDown = false
let stagePointerClear = 0
const sentinel = "\u200b"
const modifierKeys = [["Ctrl", "ControlLeft"], ["Alt", "AltLeft"], ["Shift", "ShiftLeft"], ["Meta", "MetaLeft"]] as const
const rows = [
  [["Esc", "Escape"], ["Tab", "Tab"], ["Home", "Home"], ["End", "End"], ["PgUp", "PageUp"], ["PgDn", "PageDown"]],
  [["←", "ArrowLeft"], ["↑", "ArrowUp"], ["↓", "ArrowDown"], ["→", "ArrowRight"], ["⌫", "Backspace"], ["Del", "Delete"], ["↵", "Enter"]],
  Array.from({ length: 12 }, (_, index) => [`F${index + 1}`, `F${index + 1}`]),
  ["A", "C", "V", "X", "Z", "R", "L", "D"].map(letter => [letter, `Key${letter}`]),
]
const barVisible = computed(() => inputBarOpen.value && props.enabled)
const keyboardOpen = computed(() => inputBarOpen.value || keyboard.value)
const viewportBottom = computed(() => `calc(${viewportInset.value}px + max(0.75rem, env(safe-area-inset-bottom, 0px)))`)
const barStyle = computed(() => barVisible.value ? { bottom: viewportBottom.value } : undefined)
const hackerStyle = computed(() => ({ bottom: viewportBottom.value }))
const editorStyle = computed(() => ({
  fontSize: "16px",
  ...(secureInput.value ? { WebkitTextSecurity: "disc" } : {}),
}))

function updateViewportInset(): void {
  viewportInset.value = stageViewportInset(props.stage)
}

function key(code: string): void {
  if (!props.enabled) return
  sendDesktopKey(props.send, code, modifiers.value)
  modifiers.value = []
}
function modifier(code: string): void {
  modifiers.value = modifiers.value.includes(code) ? modifiers.value.filter(value => value !== code) : [...modifiers.value, code]
}
function openInputBar(secure: boolean): void {
  if (!props.enabled || !editor.value) return
  secureInput.value = secure
  inputBarOpen.value = true
  hasComposingText.value = false
  updateViewportInset()
  editor.value.value = sentinel
  // Keep focus in the user gesture so iOS can open its system keyboard.
  editor.value.focus({ preventScroll: true })
  editor.value.setSelectionRange(sentinel.length, sentinel.length)
}
function closeInputBar(): void {
  inputBarOpen.value = false
  hasComposingText.value = false
  composing = false
  editor.value?.blur()
  if (editor.value) editor.value.value = sentinel
}
function dismissInputBar(): void {
  if (remoteFocused) dismissed = true
  autoOpened = false
  closeInputBar()
}
function toggleKeyboard(): void {
  if (inputBarOpen.value || keyboard.value) { dismissInputBar(); return }
  if (!props.enabled || !editor.value) return
  hardwareKeyboard.value = false
  dismissed = false
  autoOpened = false
  openInputBar(remoteFocused && remoteSecure)
}
function clearStagePointerDown(): void {
  stagePointerDown = false
  if (stagePointerClear) {
    window.clearTimeout(stagePointerClear)
    stagePointerClear = 0
  }
}
function onEditorFocus(): void {
  keyboard.value = true
  clearStagePointerDown()
  if (props.enabled) {
    inputBarOpen.value = true
    updateViewportInset()
  }
}
function chromeContains(node: EventTarget | null): boolean {
  if (!(node instanceof HTMLElement) || node === editor.value) return false
  if (node === document.body || node === document.documentElement) return false
  return Boolean(props.stage?.contains(node) || node.closest("[data-desktop-mobile-controls]"))
}
function restoreEditorFocus(): void {
  queueMicrotask(() => {
    if (!inputBarOpen.value || !props.enabled || !editor.value) return
    editor.value.focus({ preventScroll: true })
  })
}
function dismissBlurredInputBar(): void {
  inputBarOpen.value = false
  if (remoteFocused) dismissed = true
  autoOpened = false
}
function isTransientBodyFocus(node: EventTarget | null): boolean {
  return node === null || node === document.body || node === document.documentElement
}
function onStagePointerDown(event: PointerEvent): void {
  if (!inputBarOpen.value) return
  const target = event.target
  if (!(target instanceof Element)) return
  if (target.closest("[data-desktop-input-close]")) return
  if (target === editor.value) return
  stagePointerDown = true
  // Drop the flag after this turn when the gesture did not blur the editor
  // (toolbar preventDefault). Blur microtasks run before setTimeout(0).
  window.clearTimeout(stagePointerClear)
  stagePointerClear = window.setTimeout(() => {
    stagePointerDown = false
    stagePointerClear = 0
  }, 0)
}
function onEditorBlur(event: FocusEvent): void {
  keyboard.value = false
  hasComposingText.value = false
  composing = false
  if (!inputBarOpen.value) return
  // Toolbar, settings, and video taps can blur the editor without the user hiding the keyboard.
  if (chromeContains(event.relatedTarget) || chromeContains(document.activeElement)) {
    clearStagePointerDown()
    restoreEditorFocus()
    return
  }
  // relatedTarget is often null on mobile; wait a microtask for the new focus target.
  queueMicrotask(() => {
    if (!inputBarOpen.value) return
    if (document.activeElement === editor.value) {
      keyboard.value = true
      clearStagePointerDown()
      return
    }
    if (chromeContains(document.activeElement)) {
      clearStagePointerDown()
      restoreEditorFocus()
      return
    }
    // Stage/toolbar/video pointerdowns that leave focus on body are chrome, not OS
    // keyboard dismissal (which also lands on body without a preceding stage pointer).
    const preserve = stagePointerDown && isTransientBodyFocus(document.activeElement)
    clearStagePointerDown()
    if (preserve) {
      restoreEditorFocus()
      return
    }
    dismissBlurredInputBar()
  })
}
function input(): void {
  if (!editor.value) return
  const text = editor.value.value.replaceAll(sentinel, "")
  if (composing) {
    hasComposingText.value = text.length > 0
    return
  }
  editor.value.value = sentinel
  editor.value.setSelectionRange(sentinel.length, sentinel.length)
  hasComposingText.value = false
  if (!props.enabled || !text) return
  const code = textKey(text)
  if (modifiers.value.length && code) key(code)
  else { modifiers.value = []; sendDesktopText(props.send, text, props.platform, terminalPaste.value && props.platform !== "darwin", secureInput.value) }
}
function beforeInput(event: InputEvent): void {
  if (composing || event.isComposing) return
  const code = ({ deleteContentBackward: "Backspace", deleteContentForward: "Delete", insertLineBreak: "Enter", insertParagraph: "Enter" } as Record<string, string>)[event.inputType]
  if (code) { event.preventDefault(); key(code) }
}
function keyDown(event: KeyboardEvent): void {
  // Check keyCode === 229 for Safari WebKit bug 165004 where compositionend fires before confirming Enter.
  if (event.isComposing || composing || event.keyCode === 229) return
  if (["Backspace", "Delete", "Enter", "Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.code)) {
    event.preventDefault(); key(event.code)
  }
}
function suspendLocalUi(): void {
  modifiers.value = []
  composing = false
  hacker.value = false
  hardwareKeyboard.value = false
  secureInput.value = false
  closeInputBar()
}
function reset(): void {
  suspendLocalUi()
  remoteFocused = false; remoteSecure = false; dismissed = false; autoOpened = false
}
watch(() => props.enabled, enabled => { if (!enabled) reset() }, { flush: "sync" })
watch(() => props.textInputFocus, event => {
  if (!event) return
  const wasFocused = remoteFocused
  const wasSecure = remoteSecure
  remoteFocused = event.focused
  remoteSecure = event.focused && event.secure
  const open = inputBarOpen.value || keyboard.value

  if (!props.enabled) {
    dismissed = false
    autoOpened = false
    return
  }
  if (!event.focused) {
    dismissed = false
    const shouldClose = autoOpened && open
    autoOpened = false
    if (shouldClose) closeInputBar()
    return
  }
  if (!wasFocused || event.activated) dismissed = false
  if (!dismissed && props.autoKeyboard && !hardwareKeyboard.value && !open) {
    autoOpened = true
    openInputBar(remoteSecure)
  } else if (open && wasSecure !== remoteSecure) {
    secureInput.value = remoteSecure
  }
})
useEventListener(() => props.stage, "keydown", (event: KeyboardEvent) => {
  if (!props.enabled || event.target === editor.value || event.isComposing || event.keyCode === 229 || !event.code) return
  hardwareKeyboard.value = true
})
useEventListener(() => props.stage, "pointerdown", onStagePointerDown, { capture: true })
useEventListener(() => typeof window !== "undefined" ? window.visualViewport : null, "resize", updateViewportInset)
useEventListener(() => typeof window !== "undefined" ? window.visualViewport : null, "scroll", updateViewportInset)
useEventListener(window, "blur", suspendLocalUi)
useEventListener(document, "visibilitychange", () => { if (document.hidden) suspendLocalUi() })
watch(hacker, open => { if (open) updateViewportInset() })
defineExpose({ keyboardOpen })
</script>

<template>
  <div class="flex flex-wrap items-center gap-1" data-desktop-mobile-controls>
    <UiButton variant="ghost" class="min-h-11" :disabled="!enabled" :aria-label="t(mode === 'absolute' ? 'desktop.absoluteMouse' : 'desktop.relativeMouse')" :aria-pressed="mode === 'relative'" data-desktop-pointer-mode @pointerdown.prevent @click="mode = mode === 'absolute' ? 'relative' : 'absolute'">
      <component :is="mode === 'absolute' ? MousePointer2 : Touchpad" :size="18" aria-hidden="true" />
      {{ t(mode === 'absolute' ? 'desktop.absoluteMouse' : 'desktop.relativeMouse') }}
    </UiButton>
    <UiButton variant="ghost" size="icon" class="min-h-11 min-w-11" :portal-to="stage ?? undefined" :disabled="!enabled" :label="t('desktop.systemKeyboard')" :aria-pressed="barVisible || keyboard" data-desktop-system-keyboard @pointerdown.prevent @click="toggleKeyboard"><Keyboard :size="18" aria-hidden="true" /></UiButton>
    <UiButton variant="ghost" size="icon" class="min-h-11 min-w-11" :portal-to="stage ?? undefined" :disabled="!enabled" :label="t('desktop.hackerKeyboard')" :aria-pressed="hacker" data-desktop-hacker-keyboard @pointerdown.prevent @click="hacker = !hacker"><Code :size="18" aria-hidden="true" /></UiButton>
    <Teleport v-if="stage" :to="stage">
      <div
        :data-desktop-input-bar="barVisible ? '' : undefined"
        :class="barVisible
          ? 'absolute inset-x-3 z-20 flex items-center gap-2 rounded-xl border border-ui-border bg-ui-surface px-2.5 py-1 shadow-ui-popover'
          : 'pointer-events-none absolute bottom-0 left-0 h-px w-px overflow-hidden opacity-0'"
        :style="barStyle"
        @mousedown.prevent
      >
        <Lock v-if="barVisible && secureInput" :size="16" class="shrink-0 text-ui-text-muted" aria-hidden="true" data-desktop-input-secure />
        <div :class="barVisible ? 'relative flex min-h-11 min-w-0 flex-1 items-center' : 'h-px w-px'">
          <span v-if="barVisible && !hasComposingText" class="pointer-events-none absolute inset-x-1 truncate text-sm text-ui-text-muted">
            {{ t(secureInput ? 'desktop.passwordInputPlaceholder' : 'desktop.inputBoxPlaceholder') }}
          </span>
          <textarea
            ref="editor"
            rows="1"
            :class="barVisible ? 'min-h-11 w-full resize-none select-text [-webkit-touch-callout:default] bg-transparent px-1 py-2.5 text-ui-text outline-none' : 'h-px w-px resize-none opacity-0'"
            :style="editorStyle"
            :aria-label="t('desktop.systemKeyboard')"
            :disabled="!enabled"
            tabindex="-1"
            autocapitalize="off"
            autocomplete="off"
            :spellcheck="false"
            autocorrect="off"
            @mousedown.stop
            @focus="onEditorFocus"
            @blur="onEditorBlur"
            @keydown.stop="keyDown"
            @keyup.stop
            @beforeinput="beforeInput"
            @input="input"
            @compositionstart="composing = true; hasComposingText = true"
            @compositionend="composing = false; input()"
          />
        </div>
        <UiButton
          v-if="barVisible"
          variant="ghost"
          size="icon"
          class="min-h-11 min-w-11 shrink-0"
          :aria-label="t('desktop.hideKeyboard')"
          data-desktop-input-close
          @pointerdown.prevent
          @click="dismissInputBar"
        >
          <X :size="18" aria-hidden="true" />
        </UiButton>
      </div>
      <div v-if="hacker && enabled" role="group" :aria-label="t('desktop.hackerKeyboard')" class="absolute left-3 right-3 z-20 max-h-[50%] overflow-auto rounded-xl border border-ui-border bg-ui-surface p-2 shadow-ui-popover" :style="hackerStyle" data-desktop-key-panel @mousedown.prevent>
        <div class="mb-2 flex items-center justify-between gap-2 text-xs text-ui-text-muted">
          <span>{{ t('desktop.hackerKeyboard') }}</span>
          <UiButton size="sm" @click="hacker = false">{{ t('desktop.hideKeyboard') }}</UiButton>
        </div>
        <div class="mb-1 flex flex-wrap gap-1">
          <UiButton v-for="[label, code] in modifierKeys" :key="code" :variant="modifiers.includes(code) ? 'primary' : 'default'" class="min-h-11 min-w-11 flex-1" :aria-pressed="modifiers.includes(code)" @click="modifier(code)">{{ label }}</UiButton>
        </div>
        <div v-for="(row, index) in rows" :key="index" class="mb-1 flex flex-wrap gap-1">
          <UiButton v-for="[label, code] in row" :key="code" class="min-h-11 min-w-9 flex-1" @click="key(code!)">{{ label }}</UiButton>
        </div>
        <p class="m-0 pt-1 text-xs text-ui-text-muted">{{ t('desktop.mobileKeyboardHint') }}</p>
        <label v-if="platform !== 'darwin'" class="mt-2 flex min-h-11 items-center gap-2 text-xs">
          <UiCheckbox v-model="terminalPaste" />{{ t('desktop.terminalPaste') }}
        </label>
      </div>
    </Teleport>
  </div>
</template>
