<script setup lang="ts">
import { Clipboard, Copy, Eraser, Search, SquareCode, TextSelect } from "@lucide/vue"
import { FitAddon } from "@xterm/addon-fit"
import { ImageAddon } from "@xterm/addon-image"
import { LigaturesAddon } from "@xterm/addon-ligatures"
import { WebglAddon } from "@xterm/addon-webgl"
import { Terminal } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"
import { useMediaQuery, useResizeObserver, useTimeoutFn } from "@vueuse/core"
import { storeToRefs } from "pinia"
import { computed, nextTick, onBeforeUnmount, onMounted, onUnmounted, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { DEFAULT_TERMINAL_FONT } from "@deskfleet/client/appearance"
import type { TerminalKeyboardInputEvent } from "@deskfleet/client/terminal-keyboard"
import type { TerminalColors } from "@deskfleet/client/terminal-theme"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { terminalKeyboardApiKey, useOptionalPluginService } from "../../sdk/index.ts"
import { yieldToMain } from "../../services/yield-to-main.ts"
import { useAppearanceStore } from "../../stores/appearance.ts"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"
import { encodeKey, terminalKey, terminalShortcut, unreliableKeyCode } from "./terminal-keys.ts"
import TerminalTextOverlay from "./TerminalTextOverlay.vue"
import TerminalToolbar from "./TerminalToolbar.vue"

/** Sixel / iTerm2 inline images; size reports stay on for apps that query CSI t metrics. */
const IMAGE_ADDON_OPTIONS = {
  enableSizeReports: true,
  // 4096×4096; matches the addon default and covers large plots without unbounded decode buffers.
  pixelLimit: 16_777_216,
  // Per-surface FIFO cache (MB). Below the 128 MB default so several open tabs stay bounded.
  storageLimit: 64,
} as const

const props = withDefaults(defineProps<{
  /** Live shells wait for ready before replay, so setup can span multiple tasks. */
  deferOpen?: boolean
  /** Written once when the terminal opens; `\n` becomes a new line. */
  banner?: string
  /** Whether the connected session has finished replay and is live. */
  interactive?: boolean
  /** Whether this terminal accepts user input (independent of transient reconnects). */
  writable?: boolean
  /** Provider command output uses LF rather than PTY line endings. */
  convertEol?: boolean
  scrollback?: number
  /** Search, export, clipboard requests, and program progress for live/history viewers. */
  tools?: boolean
  /** Visible Dockview/mobile tab; becoming true refocuses the terminal. */
  active?: boolean
  /** Preview overrides; omitted values use the saved appearance. */
  fontFamily?: string
  ligatures?: boolean
  theme?: TerminalColors
}>(), { ligatures: undefined, writable: undefined, active: true })
const emit = defineEmits<{
  ready: [size: { cols: number; rows: number }]
  input: [data: string]
  resize: [size: { cols: number; rows: number }]
  /** The title the shell or running program sets with OSC 0 or 2. */
  title: [title: string]
}>()

const { t } = useI18n()
const client = usePlatformClient()
const nativeKeyboard = useOptionalPluginService(terminalKeyboardApiKey)
const container = useTemplateRef<HTMLDivElement>("container")
const toolbar = useTemplateRef<InstanceType<typeof TerminalToolbar>>("toolbar")
const { terminalFont, terminalLigatures, terminalTheme } = storeToRefs(useAppearanceStore())
const contextState = shallowRef<{ hasSelection: boolean; point: { x: number; y: number } }>({ hasSelection: false, point: { x: 0, y: 0 } })
const canInspect = computed(() => Boolean(client.application?.devtools?.inspect))
let skipTerminalRefocus = false

function prepareTerminalMenu(event: Event): void {
  const point = event instanceof MouseEvent ? { x: event.clientX, y: event.clientY } : { x: 0, y: 0 }
  contextState.value = { hasSelection: terminal.hasSelection(), point }
  skipTerminalRefocus = false
}

async function pasteToTerminal(): Promise<void> {
  if (!canWrite.value) return
  if (client.application?.edit) {
    terminal.focus()
    await client.application.edit("paste").catch(() => {})
    return
  }
  const text = await navigator.clipboard?.readText().catch(() => "")
  if (text) terminal.paste(text)
}

function onTerminalMenuCloseAutoFocus(event: Event): void {
  event.preventDefault()
  if (skipTerminalRefocus) { skipTerminalRefocus = false; return }
  if (canWrite.value && !coarsePointer.value) focus()
}

const fontFamily = computed(() => props.fontFamily === undefined ? terminalFont.value : props.fontFamily.trim() || DEFAULT_TERMINAL_FONT)
const ligatures = computed(() => props.ligatures ?? terminalLigatures.value)
const theme = computed(() => props.theme ?? terminalTheme.value)
const xtermTheme = computed(() => ({
  ...theme.value,
  overviewRulerBorder: /^#[\da-f]{6}$/i.test(theme.value.foreground) ? `${theme.value.foreground}1c` : "rgba(128, 128, 128, 0.18)",
}))
const coarsePointer = useMediaQuery("(any-pointer: coarse)")
const canWrite = computed(() => props.writable ?? props.interactive ?? false)
const textSelectOpen = ref(false)
const awaitingEntryRelease = ref(false)
const activeTouchPointers = new Set<number>()
let entryTouchPointerId: number | null = null
let touchGesture: { id: number; x: number; y: number; refocusIme: boolean } | null = null
let tapRefocusIme: boolean | null = null

function clearEntryTouchWait(event?: PointerEvent): void {
  if (event && entryTouchPointerId !== null && event.pointerId !== entryTouchPointerId) return
  entryTouchPointerId = null
  awaitingEntryRelease.value = false
  window.removeEventListener("pointerup", clearEntryTouchWait, true)
  window.removeEventListener("pointercancel", clearEntryTouchWait, true)
}

const { start: startLongPress, stop: stopLongPress } = useTimeoutFn(() => {
  const pointerId = touchGesture?.id ?? null
  touchGesture = null
  if (props.tools && !textSelectOpen.value) {
    client.haptic?.("activate")
    openTextSelect(pointerId)
  }
}, 450, { immediate: false })

function isSoftKeyboardOpen(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.keyboardOpen === "true") return true
  const viewport = typeof window !== "undefined" ? window.visualViewport : null
  return Boolean(viewport && window.innerHeight - viewport.height * viewport.scale > 120)
}

function cancelTouchGesture(event?: PointerEvent): void {
  if (!event) activeTouchPointers.clear()
  else if (event.pointerType === "touch") activeTouchPointers.delete(event.pointerId)
  if (!event || touchGesture?.id === event.pointerId) { touchGesture = null; stopLongPress() }
  if (!event || entryTouchPointerId === event.pointerId) clearEntryTouchWait(event)
}
function onSurfacePointerDown(event: PointerEvent): void {
  tapRefocusIme = null
  if (event.pointerType !== "touch") return
  activeTouchPointers.add(event.pointerId)
  if (activeTouchPointers.size > 1) { touchGesture = null; stopLongPress(); return }
  touchGesture = {
    id: event.pointerId, x: event.clientX, y: event.clientY,
    refocusIme: Boolean(terminal.textarea && document.activeElement === terminal.textarea && !isSoftKeyboardOpen()),
  }
  if (props.tools && !textSelectOpen.value) startLongPress()
}
function onSurfacePointerMove(event: PointerEvent): void {
  if (touchGesture?.id === event.pointerId && Math.hypot(event.clientX - touchGesture.x, event.clientY - touchGesture.y) > 10) {
    touchGesture = null
    stopLongPress()
  }
}
function onSurfacePointerUp(event: PointerEvent): void {
  if (touchGesture?.id === event.pointerId && !textSelectOpen.value && canWrite.value) tapRefocusIme = touchGesture.refocusIme
  cancelTouchGesture(event)
}
function onSurfaceClick(): void {
  const refocus = tapRefocusIme
  tapRefocusIme = null
  if (refocus === null || !canWrite.value || textSelectOpen.value || toolbar.value?.searchOpen || !terminal.textarea) return
  if (nativeKeyboard?.ownsFocus) {
    setNativeTerminalFocus(true, true)
    return
  }
  // Blink and WebKit ignore focus() when the hidden textarea is already activeElement after dismissing the keyboard.
  if (refocus && document.activeElement === terminal.textarea && !isSoftKeyboardOpen()) terminal.textarea.blur()
  if (document.activeElement !== terminal.textarea) terminal.focus()
}
function openTextSelect(touchPointerId: number | null = null): void {
  cancelTouchGesture()
  if (nativeKeyboard?.ownsFocus) setNativeTerminalFocus(false)
  if (document.activeElement instanceof HTMLElement && container.value?.contains(document.activeElement)) document.activeElement.blur()
  if (touchPointerId !== null) {
    entryTouchPointerId = touchPointerId
    awaitingEntryRelease.value = true
    window.addEventListener("pointerup", clearEntryTouchWait, true)
    window.addEventListener("pointercancel", clearEntryTouchWait, true)
  }
  textSelectOpen.value = true
}
function closeTextSelect(): void {
  clearEntryTouchWait()
  window.getSelection()?.removeAllRanges()
  textSelectOpen.value = false
  if (canWrite.value && !coarsePointer.value) focus()
}

const fit = new FitAddon()
let rendererReady = false
const terminal = new Terminal({
  // The official ligatures addon uses the character-joiner API.
  allowProposedApi: true,
  cursorBlink: props.interactive ?? false,
  disableStdin: !canWrite.value,
  convertEol: props.convertEol ?? false,
  fontFamily: fontFamily.value,
  fontSize: 13,
  scrollback: props.scrollback ?? 5_000,
  overviewRuler: { width: props.tools ? 8 : 0 },
  theme: xtermTheme.value,
})
const CURSOR_SEQUENCES: Record<string, { alt: string; meta: string } | undefined> = {
  ArrowLeft: { alt: "\x1bb", meta: "\x01" },
  ArrowRight: { alt: "\x1bf", meta: "\x05" },
}

// iPadOS also requests desktop pages using the MacIntel platform identifier.
const appleMobile = /iPad|iPhone|iPod/.test(navigator.platform) || /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
// HarmonyOS phone/tablet ArkWeb UAs carry OpenHarmony/ArkWeb. PC agents also
// include a Windows compatibility token — exclude those so desktop paste stays.
const harmonyMobile = /(?:OpenHarmony|ArkWeb)/i.test(navigator.userAgent)
  && !/Windows/i.test(navigator.userAgent)
const mobileKeyboard = appleMobile || /Android/i.test(navigator.userAgent) || harmonyMobile
const desktopMac = navigator.platform.startsWith("Mac") && !appleMobile
const desktopWindows = !mobileKeyboard && (/^Win/i.test(navigator.platform) || /Windows/i.test(navigator.userAgent))
terminal.loadAddon(fit)
terminal.attachCustomKeyEventHandler(event => {
  if (event.isComposing || event.key === "Dead" || event.key === "AltGraph") return true
  // Android can report the Enter that accepts an IME candidate as Process/229
  // with isComposing already false. Let xterm consume the committed text.
  if (event.key === "Process" && event.keyCode === 229 && event.code === "Enter"
      && !event.ctrlKey && !event.altKey && !event.metaKey) return true
  // Android's desktop-site UA can hide its OS. A malformed legacy code
  // still identifies these shortcut events, including Ctrl+letter with no code.
  const logicalKeys = mobileKeyboard || unreliableKeyCode(event)
  if (desktopMac && event.altKey && !event.ctrlKey && event.key.length === 1) return true
  if ((logicalKeys || navigator.maxTouchPoints > 0) && (!appleMobile || event.ctrlKey) && event.getModifierState("AltGraph")) {
    // xterm 6 handles AltGr as a third-level shift on Windows only. Android
    // keyboards may expose Ctrl+Alt with the actual layout-resolved character.
    if (!canWrite.value || Array.from(event.key).length !== 1 || event.key.charCodeAt(0) < 32) return true
    return sendShortcut(event, event.key)
  }
  const key = logicalKeys ? terminalKey(event) : event.key
  if (logicalKeys && /^(?:Control|Shift|Alt|Meta)(?:Left|Right)?$/.test(key)) {
    event.preventDefault()
    return false
  }
  if (handleTerminalCommandShortcut(key, { ctrl: event.ctrlKey, alt: event.altKey, meta: event.metaKey, shift: event.shiftKey }, { execute: event.type === "keydown" })) {
    if (event.type === "keydown") event.preventDefault()
    return false
  }

  // Match Windows Terminal / VS Code: let the browser/Electron handle native
  // paste (preserving bracketed paste without clipboard-read) on Ctrl+Shift+V
  // for Windows/Linux and Ctrl+V on Windows; macOS uses Cmd+V and macOS/Linux
  // keep Ctrl+V as ^V (\x16).
  if (
    !desktopMac && !appleMobile
    && event.ctrlKey && !event.altKey && !event.metaKey
    && key.toLowerCase() === "v"
    && (event.shiftKey || desktopWindows)
  ) {
    return false
  }

  const sequence = resolveCursorSequence(key, event.ctrlKey, event.altKey, event.shiftKey, event.metaKey)
    ?? (logicalKeys && canWrite.value ? terminalShortcut(event, key, terminal.modes.applicationCursorKeysMode) : undefined)
  return sequence === undefined || sendShortcut(event, sequence)
})

function resolveCursorSequence(key: string, ctrl: boolean, alt: boolean, shift: boolean, meta: boolean): string | undefined {
  if (ctrl || shift || alt === meta) return undefined
  const cursor = CURSOR_SEQUENCES[key]
  return cursor ? (meta ? cursor.meta : cursor.alt) : undefined
}

function isDesktopMacPlatform(): boolean {
  return navigator.platform.startsWith("Mac") && navigator.maxTouchPoints <= 1
    && !/iPad|iPhone|iPod/.test(navigator.userAgent)
}

function handleTerminalCommandShortcut(
  key: string,
  modifiers: { ctrl: boolean; alt: boolean; meta: boolean; shift?: boolean },
  options?: { execute?: boolean; allowMetaCopy?: boolean },
): boolean {
  const execute = options?.execute ?? true
  const lowered = key.toLowerCase()
  const shift = Boolean(modifiers.shift)
  // Leave Ctrl+F for Vim/Bash/Zsh; search uses Ctrl+Shift+F or Cmd+F.
  if (props.tools && !modifiers.alt && lowered === "f" && (modifiers.meta || (modifiers.ctrl && shift))) {
    if (execute) {
      setNativeTerminalFocus(false)
      void toolbar.value?.openSearch()
    }
    return true
  }
  const copyLetter = lowered === "c"
  // macOS keeps Ctrl+C as SIGINT even when text is selected; copy with Cmd+C or Ctrl+Shift+C.
  const macCtrlC = isDesktopMacPlatform() && modifiers.ctrl && !shift && !modifiers.meta
  const copyKey = copyLetter && !macCtrlC && (modifiers.ctrl || Boolean(options?.allowMetaCopy && modifiers.meta))
  if (copyKey && !modifiers.alt && terminal.hasSelection()) {
    if (execute) void navigator.clipboard?.writeText(terminal.getSelection())?.catch(() => {})
    return true
  }
  return false
}

function sendShortcut(event: KeyboardEvent, sequence: string): false {
  if (event.type === "keydown") {
    event.preventDefault()
    event.stopPropagation()
    terminal.input(sequence)
  }
  return false
}
let webglAddon: WebglAddon | undefined
let imageAddon: ImageAddon | undefined
let ligaturesAddon: LigaturesAddon | undefined
/** `@xterm/addon-webgl@0.19.0` keeps the GL context private; dispose alone does not free it (xtermjs/xterm.js#6068). */
type WebglAddonInternals = { _renderer?: { _gl?: WebGL2RenderingContext } }
function webglRenderingContext(addon: WebglAddon): WebGL2RenderingContext | undefined {
  try {
    return (addon as unknown as WebglAddonInternals)._renderer?._gl
  } catch {
    return undefined
  }
}
/**
 * Detach the WebGL renderer and force-release its GPU context.
 * Order is dispose first, then `loseContext`, so the addon's own `webglcontextlost`
 * listener is gone before we drop the context (0.19.0 does not clear its restoration timeout).
 */
function releaseWebglRenderer(addon: WebglAddon | undefined = webglAddon): void {
  if (!addon) return
  if (webglAddon === addon) webglAddon = undefined
  const gl = webglRenderingContext(addon)
  try { addon.dispose() } catch { /* already disposed */ }
  try { gl?.getExtension("WEBGL_lose_context")?.loseContext() } catch { /* ignore host / shape changes */ }
}
/** Prefer WebGL when the environment can create a context; otherwise keep the default DOM renderer. */
function attachWebglRenderer(): void {
  let addon: WebglAddon | undefined
  try {
    addon = new WebglAddon()
    addon.onContextLoss(() => { releaseWebglRenderer(addon) })
    terminal.loadAddon(addon)
    webglAddon = addon
  } catch {
    releaseWebglRenderer(addon)
  }
}
/** Load Sixel / OSC 1337 image support after the renderer so tiles bind to the active backend. */
function attachImageAddon(): void {
  const addon = new ImageAddon({ ...IMAGE_ADDON_OPTIONS })
  terminal.loadAddon(addon)
  imageAddon = addon
}
function releaseImageAddon(): void {
  if (!imageAddon) return
  try { imageAddon.dispose() } catch { /* already disposed */ }
  imageAddon = undefined
}
function updateLigatures(): void {
  if (!rendererReady || !terminal.element) return
  if (ligatures.value && !ligaturesAddon) {
    ligaturesAddon = new LigaturesAddon({ fontFeatureSettings: '"calt" on, "liga" on' })
    terminal.loadAddon(ligaturesAddon)
  } else if (!ligatures.value && ligaturesAddon) {
    ligaturesAddon.dispose()
    ligaturesAddon = undefined
  }
  // DOM rows also merge ordinary characters into spans, so disable browser shaping explicitly.
  if (!ligatures.value) terminal.element.style.fontFeatureSettings = '"calt" off, "liga" off'
  terminal.refresh(0, terminal.rows - 1)
}
const input = terminal.onData((data) => {
  if (canWrite.value) emit("input", toolbar.value?.transformInput ? toolbar.value.transformInput(data) : data)
})
const resize = terminal.onResize((size) => emit("resize", size))
const title = terminal.onTitleChange((value) => emit("title", value))
let nativeKeyboardActive = false
let unsubscribeNativeKeyboard: (() => void) | undefined
let textareaFocusCleanup: (() => void) | undefined

function dispatchSyntheticTerminalFocus(focused: boolean): void {
  if (!terminal.textarea || typeof FocusEvent === "undefined") return
  terminal.textarea.dispatchEvent(new FocusEvent(focused ? "focus" : "blur"))
}

function setNativeKeyboardActive(active: boolean, force = false): void {
  if (!nativeKeyboard || (!force && nativeKeyboardActive === active)) return
  nativeKeyboardActive = active
  void nativeKeyboard.setActive(active).catch(() => {})
}

function setNativeTerminalFocus(focused: boolean, force = false): void {
  if (!nativeKeyboard?.ownsFocus) return
  const changed = nativeKeyboardActive !== focused
  if (changed) dispatchSyntheticTerminalFocus(focused)
  setNativeKeyboardActive(focused, force)
}

function handleNativeKeyboardEvent(event: TerminalKeyboardInputEvent): void {
  if (event.kind === "blur") {
    if (nativeKeyboardActive) {
      nativeKeyboardActive = false
      dispatchSyntheticTerminalFocus(false)
    }
    return
  }
  if (event.kind === "paste") {
    if (canWrite.value && event.text) terminal.paste(event.text)
    return
  }
  if (event.kind === "text") {
    if (canWrite.value && event.text) terminal.input(event.text)
    return
  }
  const ctrl = Boolean(event.ctrl)
  const alt = Boolean(event.alt)
  const shift = Boolean(event.shift)
  const meta = Boolean(event.meta)
  if (handleTerminalCommandShortcut(event.key, { ctrl, alt, meta, shift }, { allowMetaCopy: true })) return
  if (meta && !ctrl && !alt && event.key.toLowerCase() === "v") {
    void pasteToTerminal()
    return
  }
  if (!canWrite.value) return
  const sequence = resolveCursorSequence(event.key, ctrl, alt, shift, meta)
    ?? encodeKey(event.key, ctrl, alt, terminal.modes.applicationCursorKeysMode, shift)
  terminal.input(sequence)
}

function focus(): void {
  // Finishing a replay must not redirect an in-progress search or text selection into shell input.
  if (toolbar.value?.searchOpen || textSelectOpen.value) return
  if (nativeKeyboard?.ownsFocus) {
    if (canWrite.value) setNativeTerminalFocus(true, true)
    return
  }
  terminal.focus()
}
watch(canWrite, (writable) => {
  terminal.options.disableStdin = !writable
  if (!writable) {
    if (nativeKeyboard?.ownsFocus) setNativeTerminalFocus(false)
    else setNativeKeyboardActive(false)
  }
})
watch(() => toolbar.value?.searchOpen, (open) => {
  if (open && nativeKeyboard?.ownsFocus) setNativeTerminalFocus(false)
})
watch(() => props.interactive, (interactive) => {
  terminal.options.cursorBlink = interactive ?? false
  if (interactive && !coarsePointer.value) focus()
})
watch(() => props.active, async (active) => {
  // Match the interactive focus path: skip coarse pointers so tab switches do not
  // force the soft keyboard open on touch clients.
  if (!active || coarsePointer.value) return
  await nextTick()
  focus()
})
watch(() => props.scrollback, (scrollback) => { terminal.options.scrollback = scrollback ?? 5_000 })
watch(fontFamily, (fontFamily) => {
  terminal.options.fontFamily = fontFamily
  // LigaturesAddon binds joiners to the family active at load; recreate it when the font changes.
  if (ligaturesAddon) {
    ligaturesAddon.dispose()
    ligaturesAddon = undefined
  }
  updateLigatures()
  if (rendererReady && container.value) fit.fit()
})
watch(ligatures, updateLigatures)
watch(xtermTheme, value => { terminal.options.theme = value })

onMounted(async () => {
  // Separate the window layout, xterm's DOM measurements and GPU setup.
  // A tab closed during either yield must not attach or allocate a context.
  if (props.deferOpen) await yieldToMain()
  if (!container.value) return
  terminal.open(container.value)
  if (props.deferOpen) await yieldToMain()
  if (!container.value) return
  const textarea = terminal.textarea
  if (textarea) {
    textarea.lang = "en"
    if (nativeKeyboard?.ownsFocus) {
      // Keep WKWebView's hidden textarea out of the responder chain so iOS's native
      // ASCII-capable UITextView owns keyboard focus without WebView keyboard flicker.
      textarea.readOnly = true
      textarea.inputMode = "none"
      textarea.tabIndex = -1
      textarea.focus = () => {
        if (canWrite.value) focus()
      }
      const onFocusIn = (event: FocusEvent) => {
        if (event.target !== textarea) setNativeTerminalFocus(false)
      }
      document.addEventListener("focusin", onFocusIn)
      textareaFocusCleanup = () => { document.removeEventListener("focusin", onFocusIn) }
      unsubscribeNativeKeyboard = nativeKeyboard.onInput?.(handleNativeKeyboardEvent)
    } else if (nativeKeyboard) {
      const onTextareaFocus = () => { if (canWrite.value) setNativeKeyboardActive(true) }
      const onTextareaBlur = () => { setNativeKeyboardActive(false) }
      textarea.addEventListener("focus", onTextareaFocus)
      textarea.addEventListener("blur", onTextareaBlur)
      textareaFocusCleanup = () => {
        textarea.removeEventListener("focus", onTextareaFocus)
        textarea.removeEventListener("blur", onTextareaBlur)
      }
      if (document.activeElement === textarea && canWrite.value) setNativeKeyboardActive(true)
    }
  }
  // WebGL needs the opened terminal element; attach before ligatures so joiners bind to the active renderer.
  attachWebglRenderer()
  attachImageAddon()
  rendererReady = true
  updateLigatures()
  fit.fit()
  if (props.banner && !canWrite.value) terminal.write("\x1b[?25l")
  if (props.banner) terminal.write(props.banner.replaceAll("\n", "\r\n"))
  emit("ready", { cols: terminal.cols, rows: terminal.rows })
})
useResizeObserver(container, ([entry]) => {
  // Hidden tabs have no usable size. Fitting to 2×1 would reflow the entire
  // scrollback twice and resize the PTY while its view is detached.
  if (rendererReady && entry && entry.contentRect.width > 0 && entry.contentRect.height > 0) fit.fit()
})
onBeforeUnmount(() => {
  stopLongPress()
  clearEntryTouchWait()
  activeTouchPointers.clear()
  textareaFocusCleanup?.()
  textareaFocusCleanup = undefined
  unsubscribeNativeKeyboard?.()
  unsubscribeNativeKeyboard = undefined
  if (nativeKeyboard?.ownsFocus) setNativeTerminalFocus(false)
  else setNativeKeyboardActive(false)
  // TerminalWorkspace remounts this surface on tab switches; release GPU and image caches before GC.
  releaseImageAddon()
  // Deregister joiners while the renderer is alive; xterm disposes its core before addons.
  ligaturesAddon?.dispose()
  ligaturesAddon = undefined
  releaseWebglRenderer()
  input.dispose()
  resize.dispose()
  title.dispose()
})
// Child controls release their subscriptions/addons before the terminal itself.
onUnmounted(() => terminal.dispose())

defineExpose({
  terminal,
  write: (data: Uint8Array, callback?: () => void) => terminal.write(data, callback),
  reset: () => {
    cancelTouchGesture()
    tapRefocusIme = null
    textSelectOpen.value = false
    terminal.reset()
    toolbar.value?.reset()
  },
  focus,
})
</script>

<template>
  <div data-terminal-surface class="relative isolate flex h-full min-h-0 w-full flex-col overflow-clip" :style="{ backgroundColor: theme.background, color: theme.foreground }">
    <!-- FitAddon measures this inner host; keep the padding on its wrapper. -->
    <UiContextMenu
      :label="t('contextMenu.terminalActions')"
      menu-class="w-48"
      trigger-class="relative flex min-h-0 flex-1 flex-col"
      :touch-long-press="false"
      :before-open="prepareTerminalMenu"
      :close-auto-focus="onTerminalMenuCloseAutoFocus"
    >
      <div
        class="relative min-h-0 flex-1 overflow-clip p-3"
        @pointerdown="onSurfacePointerDown"
        @pointermove="onSurfacePointerMove"
        @pointerup="onSurfacePointerUp"
        @pointercancel="cancelTouchGesture"
        @click="onSurfaceClick"
      >
        <div ref="container" data-terminal-container class="h-full min-h-0 w-full" />
        <TerminalTextOverlay
          v-if="tools && textSelectOpen"
          :terminal="terminal"
          :font-family="fontFamily"
          :theme="theme"
          :awaiting-entry-release="awaitingEntryRelease"
          @close="closeTextSelect"
        />
      </div>
      <template #menu>
        <UiMenuItem :icon="Copy" :disabled="!contextState.hasSelection" data-terminal-action="copy" @select="copyClipboardText(terminal.getSelection())">{{ t("agent.contextMenu.copy") }}</UiMenuItem>
        <UiMenuItem v-if="canWrite" :icon="Clipboard" data-terminal-action="paste" @select="pasteToTerminal">{{ t("agent.contextMenu.paste") }}</UiMenuItem>
        <UiMenuItem :icon="TextSelect" data-terminal-action="select-all" @select="terminal.selectAll()">{{ t("agent.contextMenu.selectAll") }}</UiMenuItem>
        <UiMenuSeparator />
        <UiMenuItem v-if="tools" :icon="Search" data-terminal-action="search" @select="() => { skipTerminalRefocus = true; void toolbar?.openSearch() }">{{ t("terminal.searchLabel") }}</UiMenuItem>
        <UiMenuItem :icon="Eraser" data-terminal-action="clear" @select="terminal.clear()">{{ t("contextMenu.clearTerminal") }}</UiMenuItem>
        <template v-if="canInspect">
          <UiMenuSeparator />
          <UiMenuItem :icon="SquareCode" data-terminal-action="inspect" @select="() => { skipTerminalRefocus = true; void client.application?.devtools?.inspect?.(contextState.point).catch(() => {}) }">{{ t("agent.contextMenu.inspect") }}</UiMenuItem>
        </template>
      </template>
    </UiContextMenu>
    <TerminalToolbar
      v-if="tools"
      ref="toolbar"
      :terminal="terminal"
      :interactive="interactive ?? false"
      :writable="canWrite"
      :text-select-open="textSelectOpen"
      @toggle-text-select="textSelectOpen ? closeTextSelect() : openTextSelect()"
    />
  </div>
</template>
