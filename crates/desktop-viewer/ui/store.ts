import { batch, cleanup, effect, host, keyboardFrame, keymap, safeArea, setColorScheme, signal, windowSize } from "nsh";
import { addTranslations, setLocale, t } from "nsh/i18n";
import { BackHandler } from "nsh/mobile";
import {
  MARGIN,
  MOBILE_CONTROL_HEIGHT,
  STATUS_KEYS,
  ViewerBridge,
  codecLabel,
  type Bounds,
  type Bridge,
  type BridgePatch,
  type Panel,
  type StreamStats,
  type ToolbarAction,
  type ToolbarState,
} from "./types";

/** Fine-grained Pinia-style reactive state backed by NSH native signals. */
function createStore<T extends object>(initial: T): T & { $patch: (partial: Partial<T>) => void } {
  const out = {} as T & { $patch: (partial: Partial<T>) => void };
  const sigs = {} as { [K in keyof T]: ReturnType<typeof signal<T[K]>> };
  for (const key of Object.keys(initial) as Array<keyof T>) {
    const s = signal(initial[key]);
    sigs[key] = s;
    Object.defineProperty(out, key, { enumerable: true, get: () => s(), set: (v: T[K]) => s.set(v) });
  }
  out.$patch = (partial) => batch(() => {
    for (const key of Object.keys(partial) as Array<keyof T>) {
      if (partial[key] !== undefined) sigs[key].set(partial[key] as T[K]);
    }
  });
  return out;
}

const EMPTY_BOUNDS: Bounds = { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } };
const toRect = (b: Bounds): [number, number, number, number] => [b.origin.x, b.origin.y, b.size.width, b.size.height];

let bridge: Bridge | null = null;

const state = createStore({
  host: null as unknown as ToolbarState,
  stats: null as unknown as StreamStats,
  zoom: 1,
  openPanel: null as Panel | null,
  collapsed: false,
  hackerOpen: false,
  selectOpen: false,
  gripFocused: false,
  offset: null as [number, number] | null,
  toolbarBounds: EMPTY_BOUNDS,
  barBounds: EMPTY_BOUNDS,
});

function readInsets() {
  const sa = safeArea();
  const kb = keyboardFrame();
  const hi = state.host?.insets;
  const mobile = Boolean(state.host?.mobile);
  return {
    left: Math.max(sa?.left || 0, hi?.[0] || 0),
    top: Math.max(sa?.top || 0, hi?.[1] || 0),
    right: Math.max(sa?.right || 0, hi?.[2] || 0),
    // Mobile native hosts already resize/offset for the IME; don't subtract keyboardFrame again.
    bottom: Math.max(sa?.bottom || 0, mobile ? 0 : (kb?.height || 0), hi?.[3] || 0),
  };
}

export const store = {
  get host() { return state.host; },
  get ui() { return state.host.ui; },
  get mobile() { return state.host.mobile; },
  get stats() { return state.stats; },
  get zoom() { return state.zoom; },
  get openPanel() { return state.openPanel; },
  get collapsed() { return state.collapsed; },
  get hackerOpen() { return state.hackerOpen; },
  get offset() { return state.offset; },
  get insets() { return readInsets(); },
  get usable() {
    const w = windowSize();
    const i = readInsets();
    return {
      width: Math.max(0, w.width - i.left - i.right),
      height: Math.max(0, w.height - i.top - i.bottom),
    };
  },
  get connected() { return state.host.ui.status === "connected"; },
  get controlsEnabled() {
    const h = state.host;
    return Boolean(h && h.ui.status === "connected" && h.ui.control && h.ui.inputReady && !h.paused);
  },
  get showInputBar() { return Boolean(state.host?.mobile && state.host?.keyboardOpen && this.controlsEnabled); },
  get statusText() { return t(STATUS_KEYS[state.host.ui.status], { codec: codecLabel(state.host.ui.codec) }); },
  get clampedOffset(): [number, number] | null {
    const raw = state.offset;
    if (!raw) return null;
    const w = windowSize();
    const i = readInsets();
    const { width: tw, height: th } = state.toolbarBounds.size;
    const minX = i.left + MARGIN;
    const minY = i.top + MARGIN;
    const maxX = Math.max(i.left, w.width - i.right - tw - MARGIN);
    const maxY = Math.max(i.top, w.height - i.bottom - th - MARGIN);
    return [
      Math.min(Math.max(raw[0], Math.min(minX, maxX)), maxX),
      Math.min(Math.max(raw[1], Math.min(minY, maxY)), maxY),
    ];
  },

  extent: (desktop: number) => (state.host.mobile ? MOBILE_CONTROL_HEIGHT : desktop),
  setToolbarBounds: (b: Bounds) => { state.toolbarBounds = b; },
  setBarBounds: (b: Bounds) => { state.barBounds = b; },
  moveToolbar: (x: number, y: number) => { state.offset = [x, y]; },
  toolbarOrigin: (): [number, number] =>
    store.clampedOffset ?? [state.toolbarBounds.origin.x, state.toolbarBounds.origin.y],

  setGripFocused(focused: boolean) {
    state.gripFocused = focused;
    if (focused) bridge?.dispatch({ type: "releaseInput" });
  },
  setSelectOpen(open: boolean) {
    state.selectOpen = open;
    if (open) bridge?.dispatch({ type: "releaseInput" });
  },
  closePanel() {
    state.$patch({ openPanel: null, selectOpen: false });
  },
  setPanel(panel: Panel, open: boolean) {
    const next = open ? panel : state.openPanel === panel ? null : state.openPanel;
    if (next === state.openPanel) return;
    if (next !== null) {
      state.$patch({ openPanel: next, hackerOpen: false });
      bridge?.dispatch({ type: "releaseInput" });
    } else {
      state.$patch({ openPanel: null, selectOpen: false });
    }
  },
  toggleCollapsed() {
    state.$patch({ collapsed: !state.collapsed, openPanel: null, selectOpen: false, hackerOpen: false });
    bridge?.dispatch({ type: "releaseInput" });
  },
  toggleHacker() {
    if (!this.controlsEnabled && !state.hackerOpen) return;
    const next = !state.hackerOpen;
    if (next && state.host?.keyboardOpen) {
      bridge?.dispatch({ type: "toggleKeyboard" });
    }
    state.$patch(next ? { hackerOpen: true, openPanel: null, selectOpen: false } : { hackerOpen: false });
    bridge?.dispatch({ type: "releaseInput" });
  },
  emit(action: ToolbarAction) {
    const closeFor =
      action.type === "reconnect" || action.type === "disconnect" ||
      action.type === "selectDisplay" || action.type === "selectCodec" ||
      action.type === "toggleDrawer" || action.type === "toggleKeyboard" ||
      action.type === "toggleDrag" || action.type === "shortcut" ||
      action.type === "secureAttention" || action.type === "syncClipboard" ||
      action.type === "toggleMouseMode" || action.type === "setRotation";
    if (closeFor) {
      this.closePanel();
      if (action.type === "reconnect" || action.type === "disconnect" || action.type === "toggleDrawer") {
        state.hackerOpen = false;
      }
    }
    // Opening system keyboard dismisses hacker keyboard (mutual exclusivity).
    if (action.type === "toggleKeyboard" && !state.host?.keyboardOpen) {
      state.hackerOpen = false;
    }
    bridge?.dispatch(action);
  },
};

function createHostBridge(): Bridge {
  const queue: BridgePatch[] = [];
  let wake: ((patch: BridgePatch | null) => void) | null = null;
  let closed = false;
  const off = host.on("patch", (patch: unknown) => {
    if (closed || !patch || typeof patch !== "object") return;
    const next = patch as BridgePatch;
    if (wake) { const resolve = wake; wake = null; resolve(next); }
    else queue.push(next);
  });
  return {
    initialSnapshot: () => (host.params as { snapshot: ReturnType<Bridge["initialSnapshot"]> }).snapshot,
    nextPatch: () => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => { wake = resolve; });
    },
    setUiRegion: (capturing, rects) => { host.post("uiRegion", { capturing, rects }); },
    dispatch: (action) => { host.post("action", action); },
    dispose: () => {
      closed = true;
      off();
      if (wake) { const resolve = wake; wake = null; resolve(null); }
    },
  };
}

export function initStore(slotId: string): void {
  const b = typeof ViewerBridge === "function" ? new ViewerBridge(slotId) : createHostBridge();
  bridge = b;
  const init = b.initialSnapshot();
  addTranslations(init.locales);
  setLocale(init.toolbar.ui.locale || "en");
  const initDark = init.toolbar.ui.theme === "dark" ? true : init.toolbar.ui.theme === "light" ? false : init.toolbar.dark;
  setColorScheme(initDark ? "dark" : "light");
  state.$patch({ host: init.toolbar, stats: init.stats, zoom: init.zoom });

  effect(() => {
    const h = state.host;
    if (!h) return;
    const dark = h.ui.theme === "dark" ? true : h.ui.theme === "light" ? false : h.dark;
    setColorScheme(dark ? "dark" : "light");
    setLocale(h.ui.locale || "en");
    if (h.ui.status !== "connected") store.closePanel();
    if (!store.controlsEnabled) state.hackerOpen = false;
  });

  effect(() => {
    if (!state.host) return;
    const capturing = !store.connected || state.openPanel !== null || state.selectOpen || state.hackerOpen || state.gripFocused;
    const rects: Array<[number, number, number, number]> = [];
    if (state.toolbarBounds.size.width > 0) rects.push(toRect(state.toolbarBounds));
    if (store.showInputBar && state.barBounds.size.width > 0) rects.push(toRect(state.barBounds));
    b.setUiRegion(capturing, rects);
  });

  effect(() => {
    if (state.openPanel === null && !state.selectOpen && state.hackerOpen) {
      keymap.bind("escape", () => { state.hackerOpen = false; b.dispatch({ type: "releaseInput" }); });
    }
  });

  effect(() => {
    if (!state.gripFocused) return;
    const nudge = (dx: number, dy: number) => { const [x, y] = store.toolbarOrigin(); store.moveToolbar(x + dx, y + dy); };
    keymap.bind("left", () => nudge(-16, 0));
    keymap.bind("right", () => nudge(16, 0));
    keymap.bind("up", () => nudge(0, -16));
    keymap.bind("down", () => nudge(0, 16));
    keymap.bind("escape", () => { state.gripFocused = false; });
  });

  const backSub = typeof BackHandler?.on === "function"
    ? BackHandler.on("press", () => {
        if (state.selectOpen) {
          state.selectOpen = false;
          return true;
        }
        if (state.openPanel !== null) {
          store.closePanel();
          return true;
        }
        if (state.hackerOpen) {
          state.hackerOpen = false;
          b.dispatch({ type: "releaseInput" });
          return true;
        }
        if (state.host?.keyboardOpen) {
          b.dispatch({ type: "toggleKeyboard" });
          return true;
        }
        return false;
      })
    : null;

  let alive = true;
  cleanup(() => { alive = false; bridge = null; backSub?.remove(); b.dispose(); });
  void (async () => {
    while (alive) {
      const patch = await b.nextPatch();
      if (!alive || !patch) break;
      state.$patch({ host: patch.toolbar, stats: patch.stats, zoom: patch.zoom });
    }
  })();
}
