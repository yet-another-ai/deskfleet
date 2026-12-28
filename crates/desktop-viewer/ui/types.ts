import { nativeModule } from "nsh";
import { t } from "nsh/i18n";

export type Status = "connecting" | "starting" | "connected" | "disconnected" | "error";
export type Codec = "h264" | "h265" | "av1" | "pyrowave";
export type CodecPreference = "auto" | Codec;
export type VideoRotation = "0" | "90" | "180" | "270";
export type Panel = "control" | "config" | "monitor";
export type Quality = "waiting" | "good" | "fair" | "poor";
export type ColorToken = "foreground" | "muted-foreground" | "faint" | "destructive" | "primary";

export interface Display { id: number; name: string | null; displayNumber: number | null; width: number; height: number }

export interface UiState {
  status: Status; title: string; codec: Codec | null; codecPreference: CodecPreference; availableCodecs: Codec[];
  displays: Display[]; displayId: number; control: boolean; audioAvailable: boolean; audioMuted: boolean;
  inputReady: boolean; secureAttention: boolean; error: string | null; settingsError: string | null;
  inputError: string | null; locale: string | null; theme: string | null; platform: string | null;
}

export interface ToolbarState {
  ui: UiState; mobile: boolean; relativeMouse: boolean; dragging: boolean;
  keyboardOpen: boolean; autoKeyboard: boolean; inputSecure: boolean; composingText: string;
  pasteShift: boolean; modifiers: [boolean, boolean, boolean, boolean];
  paused: boolean; reverseScroll: boolean; clipboardSharing: boolean;
  pinchZoom: boolean; rotation: VideoRotation; fullscreen: boolean; canDrawer: boolean; drawer: boolean; dark: boolean;
  insets: [number, number, number, number];
}

export interface StreamStats {
  live: boolean; bitrateBps: number; fps: number; packetLoss: number; jitterMs: number;
  width: number; height: number; packetsLost: number; skippedFrames: number; keyframeRequests: number;
  history: number[]; quality: Quality;
}

export type ToolbarAction =
  | { type: "releaseInput" | "toggleControl" | "toggleMouseMode" | "toggleDrag" | "syncClipboard" | "close" | "toggleKeyboard" | "toggleFullscreen" | "toggleDrawer" | "resetZoom" | "secureAttention" | "reconnect" | "disconnect" }
  | { type: "setAutoKeyboard" | "setPasteShift" | "setControl" | "setAudioMuted" | "setReverseScroll" | "setClipboardSharing" | "setPinchZoom"; value: boolean }
  | { type: "toggleModifier" | "key" | "text"; value: string }
  | { type: "shortcut"; value: readonly string[] }
  | { type: "selectDisplay"; value: number }
  | { type: "selectCodec"; value: CodecPreference }
  | { type: "setRotation"; value: VideoRotation };

export interface Bounds { origin: { x: number; y: number }; size: { width: number; height: number } }
export interface LayoutEvent { bounds: Bounds }
export interface TouchEvent { pageX: number; pageY: number }

export interface BridgePatch { toolbar?: ToolbarState; stats?: StreamStats; zoom?: number }
export interface Bridge {
  initialSnapshot(): { toolbar: ToolbarState; stats: StreamStats; zoom: number; locales: Record<string, Record<string, string>> };
  nextPatch(): Promise<BridgePatch | null>;
  setUiRegion(capturing: boolean, rects: Array<[number, number, number, number]>): void;
  dispatch(action: ToolbarAction): void;
  dispose(): void;
}

export const { ViewerBridge, ViewerIcon } = nativeModule<{
  ViewerBridge: new (slotId: string) => Bridge;
  ViewerIcon: (props: { name: string; color: string; size?: number }) => unknown;
}>("deskfleet/viewer");

export const MARGIN = 12;
export const MOBILE_CONTROL_HEIGHT = 40;
export const PANEL_WIDTH = 288;
export const SPARK_HEIGHT = 32;
export const HISTORY_LENGTH = 30;

const CODEC_NAMES: Record<CodecPreference, string> = {
  auto: "Auto", h264: "H.264", h265: "HEVC", av1: "AV1", pyrowave: "PyroWave",
};
export const codecChoiceName = (c: CodecPreference) => CODEC_NAMES[c];
export const codecLabel = (c: Codec | null | undefined) => (c ? CODEC_NAMES[c] : "");

export const bitrateParts = (bps: number): [string, string] =>
  bps >= 1_000_000 ? [(bps / 1e6).toFixed(1), "Mbps"] : [String(Math.floor((bps + 500) / 1000)), "kbps"];

export const QUALITY_KEYS: Record<Quality, string> = {
  waiting: "qualityWaiting", good: "qualityGood", fair: "qualityFair", poor: "qualityPoor",
};
export const QUALITY_DOT_CLASS: Record<Quality, string> = {
  waiting: "bg-faint", good: "bg-success", fair: "bg-warning", poor: "bg-destructive",
};
export const STATUS_KEYS: Record<Status, string> = {
  connecting: "connecting", starting: "starting", connected: "connected", disconnected: "ready", error: "connectionFailed",
};

const MAC: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["⌘ Tab", ["MetaLeft", "Tab"]], ["⌘ Space", ["MetaLeft", "Space"]],
  ["⌃ ↑", ["ControlLeft", "ArrowUp"]], ["⌘ Q", ["MetaLeft", "KeyQ"]],
];
const WIN: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["Alt Tab", ["AltLeft", "Tab"]], ["Win", ["MetaLeft"]], ["Win D", ["MetaLeft", "KeyD"]],
  ["Ctrl Shift Esc", ["ControlLeft", "ShiftLeft", "Escape"]], ["Alt F4", ["AltLeft", "F4"]],
];
const LINUX: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["Alt Tab", ["AltLeft", "Tab"]], ["Super", ["MetaLeft"]], ["Alt F4", ["AltLeft", "F4"]],
];
export const shortcutsFor = (platform: string | null) =>
  platform === "darwin" ? MAC : platform === "win32" ? WIN : LINUX;

export function displayLabel(d: Display, index: number): string {
  const number = d.displayNumber != null ? String(d.displayNumber) : String(index + 1);
  const display = t("displayName", { number }) + (d.name ? ` · ${d.name}` : "");
  return t("displayOption", { display, width: String(d.width), height: String(d.height) });
}
