<script setup lang="ts">
import { FitAddon } from "@xterm/addon-fit"
import { ImageAddon } from "@xterm/addon-image"
import { LigaturesAddon } from "@xterm/addon-ligatures"
import { WebglAddon } from "@xterm/addon-webgl"
import { Terminal } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"
import { useMediaQuery, useResizeObserver, useTimeoutFn } from "@vueuse/core"
import { storeToRefs } from "pinia"
import { computed, onBeforeUnmount, onMounted, onUnmounted, ref, useTemplateRef, watch } from "vue"
import { DEFAULT_TERMINAL_FONT } from "@deskfleet/client/appearance"
import type { TerminalColors } from "@deskfleet/client/terminal-theme"
import { useAppearanceStore } from "../../stores/appearance.ts"
import { terminalKey, terminalShortcut, unreliableKeyCode } from "./terminal-keys.ts"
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
  /** Written once when the terminal opens; `\n` becomes a new line. */
  banner?: string
  interactive?: boolean
  /** Provider command output uses LF rather than PTY line endings. */
  convertEol?: boolean
  scrollback?: number
  /** Search, export, clipboard requests, and program progress for live/history viewers. */
  tools?: boolean
  /** Preview overrides; omitted values use the saved appearance. */
  fontFamily?: string
  ligatures?: boolean
  theme?: TerminalColors
}>(), { ligatures: undefined })
const emit = defineEmits<{
  ready: [size: { cols: number; rows: number }]
  input: [data: string]
  resize: [size: { cols: number; rows: number }]
  /** The title the shell or running program sets with OSC 0 or 2. */
  title: [title: string]
}>()

const container = useTemplateRef<HTMLDivElement>("container")
const toolbar = useTemplateRef<InstanceType<typeof TerminalToolbar>>("toolbar")
const { terminalFont, terminalLigatures, terminalTheme } = storeToRefs(useAppearanceStore())

const fontFamily = computed(() => props.fontFamily === undefined ? terminalFont.value : props.fontFamily.trim() || DEFAULT_TERMINAL_FONT)
const ligatures = computed(() => props.ligatures ?? terminalLigatures.value)
const theme = computed(() => props.theme ?? terminalTheme.value)
const xtermTheme = computed(() => ({
  ...theme.value,
  overviewRulerBorder: /^#[\da-f]{6}$/i.test(theme.value.foreground) ? `${theme.value.foreground}1c` : "rgba(128, 128, 128, 0.18)",
}))
const coarsePointer = useMediaQuery("(pointer: coarse)")
const textSelectOpen = ref(false)
const activeTouchPointers = new Set<number>()
let longPressOrigin: { id: number; x: number; y: number } | null = null
const { start: startLongPress, stop: stopLongPress } = useTimeoutFn(() => {
  longPressOrigin = null
  if (props.tools && !textSelectOpen.value) openTextSelect()
}, 450, { immediate: false })

function cancelLongPress(event?: PointerEvent): void {
  if (event?.pointerType === "touch") activeTouchPointers.delete(event.pointerId)
  if (!event || longPressOrigin?.id === event.pointerId) { longPressOrigin = null; stopLongPress() }
}
function onSurfacePointerDown(event: PointerEvent): void {
  if (!props.tools || textSelectOpen.value || event.pointerType !== "touch") return
  activeTouchPointers.add(event.pointerId)
  if (activeTouchPointers.size > 1) { longPressOrigin = null; stopLongPress(); return }
  longPressOrigin = { id: event.pointerId, x: event.clientX, y: event.clientY }
  startLongPress()
}
function onSurfacePointerMove(event: PointerEvent): void {
  if (longPressOrigin?.id === event.pointerId && Math.hypot(event.clientX - longPressOrigin.x, event.clientY - longPressOrigin.y) > 10) {
    longPressOrigin = null
    stopLongPress()
  }
}
function openTextSelect(): void {
  cancelLongPress()
  if (document.activeElement instanceof HTMLElement && container.value?.contains(document.activeElement)) document.activeElement.blur()
  textSelectOpen.value = true
}
function closeTextSelect(): void {
  window.getSelection()?.removeAllRanges()
  textSelectOpen.value = false
  if (props.interactive && !coarsePointer.value) focus()
}

const fit = new FitAddon()
const terminal = new Terminal({
  // The official ligatures addon uses the character-joiner API.
  allowProposedApi: true,
  cursorBlink: props.interactive ?? false,
  disableStdin: !props.interactive,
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
const mobileKeyboard = appleMobile || /Android/i.test(navigator.userAgent)
const desktopMac = navigator.platform.startsWith("Mac") && !appleMobile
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
    if (!props.interactive || Array.from(event.key).length !== 1 || event.key.charCodeAt(0) < 32) return true
    return sendShortcut(event, event.key)
  }
  const key = logicalKeys ? terminalKey(event) : event.key
  if (logicalKeys && /^(?:Control|Shift|Alt|Meta)(?:Left|Right)?$/.test(key)) {
    event.preventDefault()
    return false
  }
  if (props.tools && (event.ctrlKey || event.metaKey) && !event.altKey && key.toLowerCase() === "f") {
    if (event.type === "keydown") {
      event.preventDefault()
      void toolbar.value?.openSearch()
    }
    return false
  }

  if (event.ctrlKey && !event.altKey && key === "c" && terminal.hasSelection()) {
    if (event.type === "keydown") {
      event.preventDefault()
      void navigator.clipboard?.writeText(terminal.getSelection())?.catch(() => {})
    }
    return false
  }

  const cursor = !event.ctrlKey && !event.shiftKey && event.altKey !== event.metaKey
    ? CURSOR_SEQUENCES[key]
    : undefined
  const sequence = cursor ? (event.metaKey ? cursor.meta : cursor.alt)
    : logicalKeys && props.interactive ? terminalShortcut(event, key, terminal.modes.applicationCursorKeysMode) : undefined
  return sequence === undefined || sendShortcut(event, sequence)
})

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
  if (!terminal.element) return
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
  if (props.interactive) emit("input", toolbar.value?.transformInput ? toolbar.value.transformInput(data) : data)
})
const resize = terminal.onResize((size) => emit("resize", size))
const title = terminal.onTitleChange((value) => emit("title", value))
function focus(): void {
  // Finishing a replay must not redirect an in-progress search or text selection into shell input.
  if (!toolbar.value?.searchOpen && !textSelectOpen.value) terminal.focus()
}
watch(() => props.interactive, (interactive) => {
  terminal.options.disableStdin = !interactive
  terminal.options.cursorBlink = interactive ?? false
  if (interactive) focus()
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
  if (container.value) fit.fit()
})
watch(ligatures, updateLigatures)
watch(xtermTheme, value => { terminal.options.theme = value })

onMounted(() => {
  terminal.open(container.value!)
  // WebGL needs the opened terminal element; attach before ligatures so joiners bind to the active renderer.
  attachWebglRenderer()
  attachImageAddon()
  updateLigatures()
  fit.fit()
  if (props.banner && !props.interactive) terminal.write("\x1b[?25l")
  if (props.banner) terminal.write(props.banner.replaceAll("\n", "\r\n"))
  emit("ready", { cols: terminal.cols, rows: terminal.rows })
})
useResizeObserver(container, () => fit.fit())
onBeforeUnmount(() => {
  stopLongPress()
  activeTouchPointers.clear()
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
    stopLongPress()
    longPressOrigin = null
    activeTouchPointers.clear()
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
    <div
      class="relative min-h-0 flex-1 overflow-clip p-3"
      @pointerdown="onSurfacePointerDown"
      @pointermove="onSurfacePointerMove"
      @pointerup="cancelLongPress"
      @pointercancel="cancelLongPress"
    >
      <div ref="container" data-terminal-container class="h-full min-h-0 w-full" />
      <TerminalTextOverlay
        v-if="tools && textSelectOpen"
        :terminal="terminal"
        :font-family="fontFamily"
        :theme="theme"
        @close="closeTextSelect"
      />
    </div>
    <TerminalToolbar
      v-if="tools"
      ref="toolbar"
      :terminal="terminal"
      :interactive="interactive ?? false"
      :text-select-open="textSelectOpen"
      @toggle-text-select="textSelectOpen ? closeTextSelect() : openTextSelect()"
    />
  </div>
</template>
