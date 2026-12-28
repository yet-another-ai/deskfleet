import enUS from "../../locales/en-US.json"
import jaJP from "../../locales/ja-JP.json"
import zhCN from "../../locales/zh-cmn-Hans-CN.json"

export type Status = "connecting" | "starting" | "connected" | "disconnected" | "error"
export type Codec = "h264" | "h265" | "av1" | "pyrowave"
export type CodecPreference = "auto" | Codec
export type VideoRotation = "0" | "90" | "180" | "270"
export type Quality = "waiting" | "good" | "fair" | "poor"
export interface Display { id: number; name: string | null; displayNumber: number | null; width: number; height: number }
export interface UiState {
  status: Status; title: string; codec: Codec | null; codecPreference: CodecPreference; availableCodecs: Codec[]
  displays: Display[]; displayId: number; control: boolean; audioAvailable: boolean; audioMuted: boolean
  inputReady: boolean; secureAttention: boolean; error: string | null; settingsError: string | null
  inputError: string | null; locale: string | null; theme: string | null; platform: string | null
}
export interface ToolbarState {
  ui: UiState; mobile: boolean; relativeMouse: boolean; dragging: boolean
  keyboardOpen: boolean; autoKeyboard: boolean; inputSecure: boolean; composingText: string
  pasteShift: boolean; modifiers: [boolean, boolean, boolean, boolean]
  paused: boolean; reverseScroll: boolean; clipboardSharing: boolean
  pinchZoom: boolean; rotation: VideoRotation; fullscreen: boolean
  canDrawer: boolean; drawer: boolean; dark: boolean
  insets: [number, number, number, number]
}
export interface StreamStats {
  live: boolean; bitrateBps: number; fps: number; packetLoss: number; jitterMs: number
  width: number; height: number; packetsLost: number; skippedFrames: number; keyframeRequests: number
  history: number[]; quality: Quality
}
export type ToolbarAction =
  | { type: "releaseInput" | "toggleControl" | "toggleMouseMode" | "toggleDrag" | "syncClipboard" | "close" | "toggleKeyboard" | "toggleFullscreen" | "toggleDrawer" | "resetZoom" | "secureAttention" | "reconnect" | "disconnect" }
  | { type: "setAutoKeyboard" | "setPasteShift" | "setControl" | "setAudioMuted" | "setReverseScroll" | "setClipboardSharing" | "setPinchZoom"; value: boolean }
  | { type: "toggleModifier" | "key" | "text"; value: string }
  | { type: "shortcut"; value: readonly string[] }
  | { type: "selectDisplay"; value: number }
  | { type: "selectCodec"; value: CodecPreference }
  | { type: "setRotation"; value: VideoRotation }
export interface BridgePatch { toolbar?: ToolbarState; stats?: StreamStats; zoom?: number }
export interface BridgeSnapshot { toolbar: ToolbarState; stats: StreamStats; zoom: number }

interface NshPlayer {
  runModule(entry: string, options?: { capabilities?: string; params?: Record<string, unknown> }): Promise<void>
  hostEvent(event: string, payload?: unknown): void
  setDark(dark: boolean): void
  stop(): void
}

const toDesktopLocale = (src: { desktop: Record<string, string> }) =>
  Object.fromEntries(Object.entries(src.desktop).map(([k, v]) => [k, v.replace(/(?<!%)\{/gu, "%{")]))

const DESKTOP_LOCALES = {
  en: toDesktopLocale(enUS),
  zh: toDesktopLocale(zhCN),
  ja: toDesktopLocale(jaJP),
}

const MODIFIER_INDEX: Record<string, number> = { ControlLeft: 0, AltLeft: 1, ShiftLeft: 2, MetaLeft: 3 }
const assetUrl = (path: string) => new URL(`nsh-viewer/${path}`, document.baseURI).href

let runtimePromise: Promise<{ createPlayer: (el: HTMLElement, opts: Record<string, unknown>) => Promise<NshPlayer> }> | null = null

export function createSnapshot(
  toolbar: Omit<Partial<ToolbarState>, "ui"> & { ui?: Partial<UiState> } = {},
  stats: Partial<StreamStats> = {},
  zoom = 1,
): BridgeSnapshot {
  const { ui, ...rest } = toolbar
  const bitrateBps = stats.bitrateBps ?? 8_400_000
  return {
    zoom,
    toolbar: {
      mobile: false, relativeMouse: true, dragging: false, keyboardOpen: false, autoKeyboard: true,
      inputSecure: false, composingText: "", pasteShift: false, modifiers: [false, false, false, false],
      paused: false, reverseScroll: false, clipboardSharing: true, pinchZoom: true, rotation: "0",
      fullscreen: false, canDrawer: Boolean(rest.mobile), drawer: false, dark: false, insets: [0, 0, 0, 0], ...rest,
      ui: {
        status: "connected", title: "Mac Studio — Main Display", codec: "h264", codecPreference: "auto",
        availableCodecs: ["h264", "h265", "av1", "pyrowave"],
        displays: [
          { id: 1, name: "Studio Display", displayNumber: 1, width: 2560, height: 1440 },
          { id: 2, name: "Side Monitor", displayNumber: 2, width: 1920, height: 1080 },
        ],
        displayId: 1, control: true, audioAvailable: true, audioMuted: false, inputReady: true,
        secureAttention: false, error: null, settingsError: null, inputError: null,
        locale: null, theme: null, platform: "darwin", ...ui,
      },
    },
    stats: {
      live: true, bitrateBps, fps: 60, packetLoss: 0, jitterMs: 1.8, width: 2560, height: 1440,
      packetsLost: 0, skippedFrames: 0, keyframeRequests: 1, quality: "good",
      history: Array.from({ length: 30 }, (_, i) =>
        Math.max(200_000, Math.round(bitrateBps * (1 + Math.sin(i * 0.45) * 0.12 + Math.cos(i * 0.2) * 0.06)))),
      ...stats,
    },
  }
}

export function applyStoryAction(snap: BridgeSnapshot, action: ToolbarAction): BridgeSnapshot {
  const toolbar: ToolbarState = { ...snap.toolbar, ui: { ...snap.toolbar.ui }, modifiers: [...snap.toolbar.modifiers] }
  let zoom = snap.zoom
  switch (action.type) {
    case "toggleControl": toolbar.paused = !toolbar.paused; break
    case "toggleMouseMode": toolbar.relativeMouse = !toolbar.relativeMouse; break
    case "toggleDrag": toolbar.dragging = !toolbar.dragging; break
    case "toggleKeyboard": toolbar.keyboardOpen = !toolbar.keyboardOpen; break
    case "toggleFullscreen": toolbar.fullscreen = !toolbar.fullscreen; break
    case "toggleDrawer": if (toolbar.canDrawer) toolbar.drawer = !toolbar.drawer; break
    case "resetZoom": zoom = 1; break
    case "reconnect": toolbar.ui.status = "connected"; toolbar.ui.error = null; toolbar.ui.inputReady = true; break
    case "disconnect": toolbar.ui.status = "disconnected"; break
    case "setAutoKeyboard": toolbar.autoKeyboard = action.value; break
    case "setPasteShift": toolbar.pasteShift = action.value; break
    case "setControl": toolbar.ui.control = action.value; if (!action.value) toolbar.paused = false; break
    case "setAudioMuted": toolbar.ui.audioMuted = action.value; break
    case "setReverseScroll": toolbar.reverseScroll = action.value; break
    case "setClipboardSharing": toolbar.clipboardSharing = action.value; break
    case "setPinchZoom": toolbar.pinchZoom = action.value; break
    case "selectDisplay": toolbar.ui.displayId = action.value; break
    case "selectCodec": toolbar.ui.codecPreference = action.value; if (action.value !== "auto") toolbar.ui.codec = action.value; break
    case "setRotation": toolbar.rotation = action.value; break
    case "toggleModifier": { const i = MODIFIER_INDEX[action.value]; if (i !== undefined) toolbar.modifiers[i] = !toolbar.modifiers[i]; break }
  }
  return { ...snap, toolbar, zoom }
}

export async function mountNshViewer(opts: {
  container: HTMLElement
  snapshot: BridgeSnapshot
  dark: boolean
  onAction?: (action: ToolbarAction) => void
  onUiRegion?: (capturing: boolean, rectCount: number) => void
  onError?: (message: string) => void
}) {
  runtimePromise ??= import(/* @vite-ignore */ assetUrl("nsh.js"))
  const { createPlayer } = await runtimePromise
  const player = await createPlayer(opts.container, {
    wasm: assetUrl("viewer-controls.wasm"),
    embedded: true,
    history: false,
    dark: opts.dark,
    idiom: opts.snapshot.toolbar.mobile ? "phone" : "desktop",
    overlay: false,
    onError: opts.onError,
    host: {
      call: () => null,
      post(name: string, payload: unknown) {
        if (name === "action" && payload && typeof payload === "object") {
          opts.onAction?.(payload as ToolbarAction)
        } else if (name === "uiRegion" && payload && typeof payload === "object") {
          const r = payload as { capturing?: boolean; rects?: unknown[] }
          opts.onUiRegion?.(Boolean(r.capturing), Array.isArray(r.rects) ? r.rects.length : 0)
        }
      },
    },
  })
  await player.runModule(assetUrl(`controls.js?t=${Date.now()}`), {
    capabilities: JSON.stringify({ host: ["action", "uiRegion"] }),
    params: { snapshot: { ...opts.snapshot, locales: DESKTOP_LOCALES } },
  })
  let disposed = false
  return {
    pushPatch: (patch: BridgePatch) => { if (!disposed) player.hostEvent("patch", patch) },
    setDark: (dark: boolean) => { if (!disposed) player.setDark(dark) },
    dispose: () => { if (!disposed) { disposed = true; player.stop(); opts.container.replaceChildren() } },
  }
}
