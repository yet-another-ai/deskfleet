import {
  AbilityConstant,
  AbilityLifecycleCallback,
  Configuration,
  ConfigurationConstant,
  EnvironmentCallback,
  UIAbility,
  common,
} from "@kit.AbilityKit";
import { accessibility } from "@kit.AccessibilityKit";
import { NodeContent, window } from "@kit.ArkUI";
import { fileIo as fs } from "@kit.CoreFileKit";
import { FrameNode } from "@ohos.arkui.node";
import { UIContext } from "@ohos.arkui.UIContext";
import deviceInfo from "@ohos.deviceInfo";
import display from "@ohos.display";
import i18n from "@ohos.i18n";
import pointer from "@ohos.multimodalInput.pointer";
import {
  CameraDriver,
  CameraReply,
  EditorEventPayload,
  EditorKeyEventPayload,
  EditorPlannedEdit,
  EditorReceipt,
  LocationDriver,
  MenuActionPayload,
  NshRuntimeContext,
  PhotosAccessReply,
  PhotosAssetItem,
  PhotosDriver,
  PhotosReadReply,
  PhotosRecentReply,
  PickedDescriptor,
  PickerDriver,
  PushDriver,
  PushEventPayload,
  PushEventReply,
  ShareDriver,
  SpeechDriver,
  SpeechReply,
  SystemReply,
  SystemRequest,
  WebEventPayload,
} from "./NshRuntimeTypes";
import { Batch, NshPlugin } from "./NshPlugin";
import { NativeTabBar, TabBarContext } from "./NativeTabBar";
import { MobileMenuHost, NativeContextMenu, NativeMenuButton } from "./NativeMobileMenus";
import { createFrameSource, FrameCallbacks, FrameRequest } from "./NativeFrames";

import { NativeAlertKeyboardMetrics, NativeAlertOptions, showNativeAlert } from "./NativeAlerts";
import { CustomImeController } from "./NativeIme";
import { isDesktopDevice, NativeDesktop } from "../desktop/NativeDesktop";
import {
  createCamera,
  createLocation,
  createPhotos,
  createPicker,
  createPush,
  createShare,
  createSpeech,
  isCameraPickerAvailable,
} from "./NshFeatures";
import { getPlatformProviders, type NshShareAnchor } from "../providers/PlatformProviders";
import { startAbilityForResult } from "./NativeExtensions";
import { NativeSystem } from "./NativeSystem";

interface ShareErrorCarrier {
  code?: number | string;
  message?: string;
}

function formatShareError(error: Object | undefined | null): string {
  if (error === undefined || error === null) {
    return String(error);
  }
  if (error instanceof Error) {
    const carrier = error as ShareErrorCarrier;
    if (typeof carrier.code === "number" && Number.isFinite(carrier.code) && error.message) {
      return `${carrier.code}: ${error.message}`;
    }
    return error.message || String(error);
  }
  if (typeof error === "object") {
    const carrier = error as ShareErrorCarrier;
    const code =
      typeof carrier.code === "number" && Number.isFinite(carrier.code) ? carrier.code : undefined;
    const message =
      typeof carrier.message === "string" && carrier.message.length > 0
        ? carrier.message
        : undefined;
    if (code !== undefined && message !== undefined) {
      return `${code}: ${message}`;
    }
    if (code !== undefined) {
      return `code ${code}`;
    }
    if (message !== undefined) {
      return message;
    }
  }
  return String(error);
}

interface HostPastedFileFdEntry {
  fd?: number;
}

function closeHostPastedFilesFds(pastedFiles?: string | null): void {
  if (!pastedFiles) {
    return;
  }
  try {
    const items = JSON.parse(pastedFiles) as HostPastedFileFdEntry[];
    if (!Array.isArray(items)) {
      return;
    }
    const seen = new Set<number>();
    for (const item of items) {
      if (
        item &&
        typeof item.fd === "number" &&
        Number.isInteger(item.fd) &&
        item.fd >= 0 &&
        !seen.has(item.fd)
      ) {
        seen.add(item.fd);
        try {
          fs.closeSync(item.fd);
        } catch {}
      }
    }
  } catch {}
}

interface AvoidRectPayload {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface AvoidAreaPayload {
  visible: boolean;
  leftRect: AvoidRectPayload;
  topRect: AvoidRectPayload;
  rightRect: AvoidRectPayload;
  bottomRect: AvoidRectPayload;
}

interface HostInitPayload {
  shareAvailable: boolean;
  speechAvailable: boolean;
  locationAvailable: boolean;
  locationAsked: boolean;
  locationStatus?: string;
  cameraPickerAvailable: boolean;
  photosAvailable: boolean;
  photosAsked: boolean;
  pushAvailable: boolean;
  sdkApiVersion: number;
  deviceType: string;
  cacheDir: string;
  filesDir: string;
  pixelRatio: number;
  maxRefreshRate?: number;
  rtl: boolean;
  lifecycle: string;
  colorMode: number;
  fontSizeScale: number;
  language: string;
  languages?: string[];
  timeZone?: string;
  regionalLocale?: string;
  is24HourClock?: boolean;
  screenReader: boolean;
  reduceMotion?: boolean;
}

interface HostCommandPayload {
  system?: SystemRequest;
  kind: string;
  enabled?: boolean;
  lightContent?: boolean;
  animated?: boolean;
  polite?: boolean;
  text?: string;
  announcement?: string;
  elementId?: number;
  surfaceId?: number;
  customId?: string;
  windowId?: number;
  openId?: number;
  limit?: number;
  filters?: string[];
  url?: string;
  orientations?: number;
}

interface NshNativeModule {
  nshRegisterSessionBinder(
    sdkApiVersion: number,
    binder: (uiContext: UIContext) => number,
    alerts: (options: NativeAlertOptions) => () => void,
  ): void;
  nshCreateSession(
    init: HostInitPayload,
    platformWindowId: number,
    resourceManager: object,
    applyBatch: (batch: Batch) => void,
    onCommand: (command: HostCommandPayload) => void,
    tabBar: (context: TabBarContext) => object,
    frames: (callbacks: FrameCallbacks) => (request: FrameRequest) => void,
    queryWindowDisplayId?: (platformWindowId: number) => number | undefined,
  ): number;
  nshCloseSession(sessionId: number): void;
  nshServiceEvent(sessionId: number, key: number, event: SystemReply): void;
  nshSpeechEvent(sessionId: number, key: number, event: SpeechReply): void;
  nshLocationPermissionEvent(
    sessionId: number,
    key: number,
    asked: boolean,
    prompted: boolean,
    status?: string,
  ): void;
  nshLocationStatusEvent(sessionId: number, status?: string): void;
  nshLocationEnabledEvent(sessionId: number, enabled: boolean): void;
  nshCameraEvent(
    sessionId: number,
    key: number,
    phase: string,
    file?: PickedDescriptor,
    error?: string,
  ): void;
  nshPhotosAccessResult(
    sessionId: number,
    requestId: number,
    granted: boolean,
    asked: boolean,
    observing?: boolean,
  ): void;
  nshPhotosRecentResult(
    sessionId: number,
    requestId: number,
    assets?: PhotosAssetItem[],
    errorCode?: number,
    errorKind?: string,
    errorMessage?: string,
  ): void;
  nshPhotosReadResult(sessionId: number, requestId: number, reply: PhotosReadReply): void;
  nshPhotosSyncState(sessionId: number, asked?: boolean, observing?: boolean): void;
  nshPhotosChangeEvent(sessionId: number): void;
  nshPushEvent(event: PushEventPayload): PushEventReply;
  nshShareEvent(sessionId: number, key: number, event: SystemReply): void;
  nshQueryNodeWindowBounds(
    sessionId: number,
    nodeId: number,
    surfaceId?: number,
  ): AvoidRectPayload | null | undefined;
  nshDesktopEvent(sessionId: number, kind: string, payload: string): void;
  nshCustomImeEvent(
    sessionId: number,
    token: number,
    nodeId: number,
    kind: string,
    text: string,
    count: number,
  ): void;
  nshAttachSubWindow(
    sessionId: number,
    windowId: number,
    content: NodeContent,
    platformWindowId: number,
  ): boolean;
  nshSetLifecycle(sessionId: number, lifecycle: string): void;
  nshMemoryPressure?(sessionId: number, level: number): void;
  nshUpdateKeyboard(sessionId: number, duration: number): void;
  nshUpdateConfig(
    sessionId: number,
    colorMode: number,
    fontSizeScale: number,
    language: string,
    rtl: boolean,
    deviceType?: string,
    pixelRatio?: number,
    languages?: string[],
    timeZone?: string,
    regionalLocale?: string,
    is24HourClock?: boolean,
    fontChanged?: boolean,
  ): void;
  nshUpdateAccessibility(sessionId: number, screenReader?: boolean, reduceMotion?: boolean): void;
  nshUpdateWindow(
    sessionId: number,
    platformWindowId: number,
    visual: AvoidAreaPayload[],
    keyboard: AvoidAreaPayload,
    maxRefreshRate?: number,
    windowWidth?: number,
    windowHeight?: number,
    foldCreases?: AvoidRectPayload[],
  ): void;
  nshOpenUrlResult(sessionId: number, openId: number, opened: boolean): void;
  nshPickImagesResult(sessionId: number, pickId: number, files: PickedDescriptor[]): void;
  nshRunUiTask(
    sessionId: number,
    taskId: number,
    uiContext: UIContext,
    bundleName: string,
    moduleName?: string,
  ): void;
  nshAbilityResult(
    sessionId: number,
    requestId: number,
    ok: boolean,
    payload?: string,
    code?: number,
    message?: string,
  ): void;
  nshReportHostError(sessionId: number, message: string): void;
  nshAttachNativeNode(targetId: number, content: FrameNode): void;
  nshAttachNativeSubtree(targetId: number, content: FrameNode, slot: NodeContent): void;
  nshRetireNativeNode(targetId: number): void;
  nshEditorEvent(targetId: number, event: EditorEventPayload): EditorReceipt;
  nshEditorKeyEvent(targetId: number, event: EditorKeyEventPayload): boolean;
  nshEditorPlanEdit(
    targetId: number,
    current: string,
    start: number,
    end: number,
    inserted: string,
    normalizePaste: boolean,
  ): EditorPlannedEdit;
  nshEditorPlanReplace(
    targetId: number,
    previous: string,
    candidate: string,
  ): EditorPlannedEdit;
  nshViewAction(action: MenuActionPayload): boolean;
  nshWebControllerAttached(targetId: number, nativeTag: string): boolean;
  nshWebNavigate(targetId: number, url: string): boolean;
  nshWebDownloadAllowed(targetId: number, url: string): boolean;
  nshWebMediaAllowed(targetId: number, kind: string): boolean;
  nshWebEvent(event: WebEventPayload): boolean;
}

let cachedNativeModule: NshNativeModule | undefined = undefined;

function getNativeModule(): NshNativeModule {
  if (cachedNativeModule !== undefined) {
    return cachedNativeModule;
  }
  const libraryName = "libnsh_platform_harmonyos.so";
  let loaded: ESObject;
  try {
    loaded = loadNativeModule(libraryName);
  } catch (error) {
    throw new Error(`${libraryName} failed to load: ${String(error)}`);
  }
  const candidate: ESObject =
    typeof loaded?.nshRegisterSessionBinder === "function" ? loaded : loaded?.default;
  const mod = candidate as NshNativeModule;
  if (!mod || typeof mod.nshRegisterSessionBinder !== "function") {
    throw new Error(`${libraryName} does not export the Native Shell OHOS host ABI`);
  }
  cachedNativeModule = mod;
  return mod;
}

function toAvoidRect(rect: window.Rect): AvoidRectPayload {
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  };
}

function toAvoidArea(area: window.AvoidArea): AvoidAreaPayload {
  return {
    visible: area.visible,
    leftRect: toAvoidRect(area.leftRect),
    topRect: toAvoidRect(area.topRect),
    rightRect: toAvoidRect(area.rightRect),
    bottomRect: toAvoidRect(area.bottomRect),
  };
}

function emptyAvoidArea(): AvoidAreaPayload {
  const zero: AvoidRectPayload = { left: 0, top: 0, width: 0, height: 0 };
  return {
    visible: false,
    leftRect: zero,
    topRect: zero,
    rightRect: zero,
    bottomRect: zero,
  };
}

function safeAvoidArea(win: window.Window, type: window.AvoidAreaType): AvoidAreaPayload {
  try {
    return toAvoidArea(win.getWindowAvoidArea(type));
  } catch {
    return emptyAvoidArea();
  }
}

interface SystemLocaleDetails {
  languages?: string[];
  timeZone?: string;
  regionalLocale?: string;
  is24HourClock?: boolean;
}

function readSystemLocaleDetails(): SystemLocaleDetails {
  let languages: string[] | undefined = undefined;
  try {
    const list = i18n.System.getPreferredLanguageList();
    if (Array.isArray(list) && list.length > 0) {
      languages = list;
    }
  } catch {}
  let timeZone: string | undefined = undefined;
  try {
    timeZone = i18n.getTimeZone().getID();
  } catch {}
  let regionalLocale: string | undefined = undefined;
  try {
    regionalLocale = i18n.System.getSystemLocaleInstance().toString();
  } catch {}
  let is24HourClock: boolean | undefined = undefined;
  try {
    is24HourClock = i18n.System.is24HourClock();
  } catch {}
  return { languages, timeZone, regionalLocale, is24HourClock };
}

class ComponentRuntimeContext implements NshRuntimeContext {
  private readonly ui: UIContext;
  private readonly mod: NshNativeModule;
  private active: boolean = true;
  private themeColorMode: ThemeColorMode = ThemeColorMode.SYSTEM;
  private focusHandler?: (componentId: string) => boolean;
  private editorFocusHandler?: (focused: boolean) => void;
  private readonly focusedEditorIds: Set<number> = new Set();
  private uiContextResolver?: (componentId: string) => UIContext | undefined;
  private windowUIContextResolver?: (windowId: number) => UIContext | undefined;
  private windowDisplayIdResolver?: (platformWindowId: number) => number | undefined;

  constructor(ui: UIContext, mod: NshNativeModule) {
    this.ui = ui;
    this.mod = mod;
  }

  colorMode(): ThemeColorMode {
    return this.themeColorMode;
  }

  setColorMode(colorMode: ThemeColorMode): void {
    this.themeColorMode = colorMode;
  }

  setFocusHandler(handler?: (componentId: string) => boolean): void {
    this.focusHandler = handler;
  }

  setEditorFocusHandler(handler?: (focused: boolean) => void): void {
    this.editorFocusHandler = handler;
  }

  setUIContextResolver(resolver?: (componentId: string) => UIContext | undefined): void {
    this.uiContextResolver = resolver;
  }

  setWindowUIContextResolver(resolver?: (windowId: number) => UIContext | undefined): void {
    this.windowUIContextResolver = resolver;
  }

  setWindowDisplayIdResolver(resolver?: (platformWindowId: number) => number | undefined): void {
    this.windowDisplayIdResolver = resolver;
  }

  getUIContextFor(componentId: string): UIContext {
    return this.uiContextResolver?.(componentId) ?? this.ui;
  }

  getWindowUIContext(windowId: number): UIContext | undefined {
    return this.windowUIContextResolver?.(windowId);
  }

  queryWindowDisplayId(platformWindowId: number): number | undefined {
    return this.windowDisplayIdResolver?.(platformWindowId);
  }

  requestFocus(componentId: string): boolean {
    if (this.focusHandler?.(componentId)) {
      return true;
    }
    try {
      this.ui.getFocusController().requestFocus(componentId);
      return true;
    } catch {
      return false;
    }
  }

  private updateEditorFocused(targetId: number, focused: boolean): void {
    const wasActive = this.focusedEditorIds.size > 0;
    if (focused) {
      this.focusedEditorIds.add(targetId);
    } else {
      this.focusedEditorIds.delete(targetId);
    }
    const nowActive = this.focusedEditorIds.size > 0;
    if (wasActive !== nowActive) {
      this.editorFocusHandler?.(nowActive);
    }
  }

  deactivate(): void {
    this.active = false;
    this.focusedEditorIds.clear();
    this.editorFocusHandler?.(false);
  }

  isActive(): boolean {
    return this.active;
  }

  getUIContext(): UIContext {
    return this.ui;
  }

  attachNativeNode(targetId: number, content: FrameNode | null): boolean {
    if (!this.active || content === null) {
      return false;
    }
    try {
      this.mod.nshAttachNativeNode(targetId, content);
      return true;
    } catch (error) {
      console.error(`[NSH] attachNativeNode(${targetId}) failed: ${String(error)}`);
      return false;
    }
  }

  attachNativeSubtree(targetId: number, content: FrameNode | null, slot: NodeContent): boolean {
    if (!this.active || content === null) {
      return false;
    }
    try {
      this.mod.nshAttachNativeSubtree(targetId, content, slot);
      return true;
    } catch (error) {
      console.error(`[NSH] attachNativeSubtree(${targetId}) failed: ${String(error)}`);
      return false;
    }
  }

  retireNativeNode(targetId: number): boolean {
    this.updateEditorFocused(targetId, false);
    try {
      this.mod.nshRetireNativeNode(targetId);
      return true;
    } catch (error) {
      console.error(`[NSH] retireNativeNode(${targetId}) failed: ${String(error)}`);
      return false;
    }
  }

  editorEvent(targetId: number, event: EditorEventPayload): EditorReceipt {
    if (!this.active) {
      closeHostPastedFilesFds(event.pastedFiles);
      return { accepted: false, count: 0 };
    }
    if (event.kind === "focus") {
      this.updateEditorFocused(targetId, true);
    } else if (event.kind === "blur") {
      this.updateEditorFocused(targetId, false);
    }
    try {
      return this.mod.nshEditorEvent(targetId, event);
    } catch {
      closeHostPastedFilesFds(event.pastedFiles);
      return { accepted: false, count: 0 };
    }
  }

  editorKeyEvent(targetId: number, event: EditorKeyEventPayload): boolean {
    if (!this.active) {
      return false;
    }
    try {
      return this.mod.nshEditorKeyEvent(targetId, event);
    } catch {
      return false;
    }
  }

  editorPlanEdit(
    targetId: number,
    current: string,
    start: number,
    end: number,
    inserted: string,
    normalizePaste: boolean,
  ): EditorPlannedEdit {
    if (!this.active) {
      return { text: current, clipped: "", caret: start, changed: false };
    }
    try {
      return this.mod.nshEditorPlanEdit(
        targetId,
        current,
        start,
        end,
        inserted,
        normalizePaste,
      );
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  editorPlanReplace(
    targetId: number,
    previous: string,
    candidate: string,
  ): EditorPlannedEdit {
    if (!this.active) {
      return { text: previous, clipped: "", caret: previous.length, changed: false };
    }
    try {
      return this.mod.nshEditorPlanReplace(targetId, previous, candidate);
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  viewAction(action: MenuActionPayload): boolean {
    if (!this.active) {
      return false;
    }
    try {
      return this.mod.nshViewAction(action);
    } catch {
      return false;
    }
  }

  webControllerAttached(targetId: number, nativeTag: string): boolean {
    if (!this.active) {
      return false;
    }
    try {
      return this.mod.nshWebControllerAttached(targetId, nativeTag);
    } catch {
      return false;
    }
  }

  webDownloadAllowed(targetId: number, url: string): boolean {
    return this.isActive() && this.mod.nshWebDownloadAllowed(targetId, url);
  }
  webMediaAllowed(targetId: number, kind: string): boolean {
    if (!this.active) {
      return false;
    }
    try {
      return this.mod.nshWebMediaAllowed(targetId, kind);
    } catch {
      return false;
    }
  }
  webNavigate(targetId: number, url: string): boolean {
    if (!this.active) {
      return true;
    }
    try {
      return this.mod.nshWebNavigate(targetId, url);
    } catch {
      return true;
    }
  }

  webEvent(event: WebEventPayload): boolean {
    if (!this.active) {
      return false;
    }
    try {
      return this.mod.nshWebEvent(event);
    } catch {
      return false;
    }
  }
}

class HostEnvironmentListener extends EnvironmentCallback {
  private readonly owner: HostSession;
  constructor(owner: HostSession) {
    super();
    this.owner = owner;
  }
  onConfigurationUpdated(config: Configuration): void {
    this.owner.onConfigurationUpdated(config);
  }
  onMemoryLevel(level: AbilityConstant.MemoryLevel): void {
    this.owner.onMemoryLevel(level);
  }
}

class HostLifecycleListener extends AbilityLifecycleCallback {
  private readonly owner: HostSession;
  constructor(owner: HostSession) {
    super();
    this.owner = owner;
  }
  onAbilityCreate(_ability: UIAbility): void {}
  onWindowStageCreate(_ability: UIAbility, _windowStage: window.WindowStage): void {}
  onWindowStageActive(_ability: UIAbility, _windowStage: window.WindowStage): void {}
  onWindowStageInactive(_ability: UIAbility, _windowStage: window.WindowStage): void {}
  onWindowStageDestroy(ability: UIAbility, windowStage: window.WindowStage): void {
    if (this.owner.matchesWindowStage(ability.context, windowStage)) {
      this.owner.close();
    }
  }
  onAbilityDestroy(ability: UIAbility): void {
    if (this.owner.matchesAbility(ability.context)) {
      this.owner.close();
    }
  }
  onAbilityForeground(_ability: UIAbility): void {}
  onAbilityBackground(_ability: UIAbility): void {}
  onAbilityContinue(_ability: UIAbility): void {}
}

class HostSession {
  private static readonly windows: Map<string, HostSession> = new Map();
  private readonly windowName: string;
  readonly sessionId: number;
  private readonly mod: NshNativeModule;
  private readonly abilityContext: common.UIAbilityContext;
  private readonly appContext?: common.ApplicationContext;
  private readonly windowStage?: window.WindowStage;
  private readonly mainWindow: window.Window;
  private readonly tabBars: Set<NativeTabBar> = new Set();
  private readonly mobileMenus: Set<MobileMenuHost> = new Set();
  private colorMode: ThemeColorMode = ThemeColorMode.SYSTEM;
  private systemColorMode: number = -1;
  private lastFontSizeScale: number = 1.0;
  private lastLanguage: string = "";
  private fontId: string = "";
  private readonly windowId: number;
  private readonly runtimeContext: ComponentRuntimeContext;
  private readonly system: NativeSystem;
  private readonly share?: ShareDriver;
  private readonly activeShares: Set<number> = new Set();
  private readonly speech?: SpeechDriver;
  private readonly location?: LocationDriver;
  private readonly camera?: CameraDriver;
  private readonly photos?: PhotosDriver;
  private readonly push?: PushDriver;
  private readonly picker?: PickerDriver;
  private readonly desktop?: NativeDesktop;
  private readonly customIme: CustomImeController;
  private readonly isDesktop: boolean;
  private readonly plugin: NshPlugin = new NshPlugin();
  private closed: boolean = false;
  private savedPointerVisible?: boolean;
  private savedBars?: window.SystemBarProperties;
  private savedStatusVisible: boolean = true;
  private savedNavigationVisible: boolean = true;
  private barsWork: Promise<void> = Promise.resolve();
  private savedOrientation?: window.Orientation;
  private orientationWork: Promise<void> = Promise.resolve();
  private envCallbackId?: number;
  private lifecycleCallbackId?: number;
  private screenReaderHandler?: (enabled: boolean) => void;
  private reduceMotionHandler?: (enabled: boolean) => void;
  private foldStatusHandler?: (status: display.FoldStatus) => void;

  private resolveEffectiveLifecycle(): string {
    if (this.desktop !== undefined) {
      if (this.desktop.isMainWindowVisible()) {
        try {
          if (this.mainWindow.isFocused()) {
            return "active";
          }
        } catch {}
      }
      if (this.desktop.hasFocusedSubWindow()) {
        return "active";
      }
      if (this.desktop.isMainWindowVisible() || this.desktop.hasVisibleSubWindows()) {
        return "inactive";
      }
      return "background";
    }
    try {
      return this.mainWindow.isWindowShowing()
        ? this.mainWindow.isFocused()
          ? "active"
          : "inactive"
        : "background";
    } catch {
      return "background";
    }
  }

  static resolveAlertOptions(options: NativeAlertOptions): NativeAlertOptions {
    const windowName = options.ui.getWindowName() ?? "";
    if (!windowName) {
      return options;
    }
    const session = HostSession.windows.get(windowName);
    if (session?.isDesktop) {
      options.desktop = true;
    }
    const subUi = session?.desktop?.getFocusedSubWindowUIContext();
    if (subUi !== undefined) {
      options.ui = subUi;
    } else if (session !== undefined && !options.sheet) {
      options.watchKeyboard = (
        onChange: (metrics: NativeAlertKeyboardMetrics) => void,
      ): (() => void) | undefined => session.watchAlertKeyboard(onChange);
    }
    if (session !== undefined && options.input !== undefined) {
      options.acquireInputAlert = (): (() => void) => session.customIme.acquireAlertInput();
    }
    return options;
  }

  private watchAlertKeyboard(
    onChange: (metrics: NativeAlertKeyboardMetrics) => void,
  ): (() => void) | undefined {
    if (this.closed) {
      return undefined;
    }
    let lastKeyboardPx = Math.max(
      0,
      safeAvoidArea(this.mainWindow, window.AvoidAreaType.TYPE_KEYBOARD).bottomRect.height,
    );
    const emit = (keyboardHeightPx: number): void => {
      if (this.closed) {
        return;
      }
      lastKeyboardPx = Math.max(0, keyboardHeightPx);
      const size = readWindowSize(this.mainWindow);
      const topInsetPx = Math.max(
        0,
        safeAvoidArea(this.mainWindow, window.AvoidAreaType.TYPE_SYSTEM).topRect.height,
      );
      onChange({
        keyboardHeightPx: lastKeyboardPx,
        windowHeightPx: size.height,
        topInsetPx,
      });
    };
    const onKeyboard = (heightPx: number): void => {
      emit(heightPx);
    };
    const onResize = (_size: window.Size): void => {
      emit(lastKeyboardPx);
    };
    try {
      this.mainWindow.on("keyboardHeightChange", onKeyboard);
    } catch {
      return undefined;
    }
    try {
      this.mainWindow.on("windowSizeChange", onResize);
    } catch {}
    emit(lastKeyboardPx);
    return (): void => {
      try {
        this.mainWindow.off("keyboardHeightChange", onKeyboard);
      } catch {}
      try {
        this.mainWindow.off("windowSizeChange", onResize);
      } catch {}
    };
  }

  private readonly onWindowStageEvent = (event: window.WindowStageEventType): void => {
    if (this.closed) {
      return;
    }
    switch (event) {
      case window.WindowStageEventType.ACTIVE:
      case window.WindowStageEventType.RESUMED:
        this.onLifecycleChanged("active");
        break;
      case window.WindowStageEventType.SHOWN:
        this.onLifecycleChanged(
          this.mainWindow.isFocused() || (this.desktop?.hasFocusedSubWindow() ?? false)
            ? "active"
            : "inactive",
        );
        break;
      case window.WindowStageEventType.INACTIVE:
      case window.WindowStageEventType.PAUSED:
        this.onLifecycleChanged(
          this.desktop?.hasFocusedSubWindow() ? "active" : "inactive",
        );
        break;
      case window.WindowStageEventType.HIDDEN:
        if (this.desktop?.hasVisibleSubWindows()) {
          this.onLifecycleChanged(
            this.desktop.hasFocusedSubWindow() ? "active" : "inactive",
          );
        } else {
          this.onLifecycleChanged("background");
        }
        break;
    }
  };

  private readonly onAvoidAreaChange = (_data: window.AvoidAreaOptions): void => {
    this.syncWindowMetrics();
  };

  private readonly onWindowSizeChange = (_size: window.Size): void => {
    this.syncWindowMetrics();
  };

  private readonly onKeyboardWillChange = (info: window.KeyboardInfo): void => {
    const duration = info.animated === false ? 0 : info.config?.duration;
    if (!this.closed && duration !== undefined) {
      this.mod.nshUpdateKeyboard(this.sessionId, duration);
    }
  };

  private readonly onKeyboardHeightChange = (_height: number): void => {
    this.syncWindowMetrics();
  };

  private readonly onNotificationPress = (): void => {
    if (this.closed || !this.isDesktop || !this.desktop) {
      return;
    }
    if (this.desktop.isMainWindowParked()) {
      try {
        this.mod.nshDesktopEvent(this.sessionId, "reopen", "{}");
      } catch {}
    } else {
      this.desktop.revealMainWindow();
    }
  };

  private readonly onSecondInstance = (rawArgs?: string[]): void => {
    if (this.closed || !this.isDesktop) {
      return;
    }
    const args: string[] = [];
    if (Array.isArray(rawArgs)) {
      for (let i = 0; i < rawArgs.length; i++) {
        if (typeof rawArgs[i] === "string") {
          args.push(rawArgs[i]);
        }
      }
    }
    if (args.length === 0 && this.desktop?.shouldSuppressSecondInstance()) {
      return;
    }
    if (this.desktop) {
      this.desktop.revealMainWindow();
    } else {
      try {
        this.mainWindow.showWindow().catch((): void => {});
      } catch {}
    }
    try {
      this.mod.nshDesktopEvent(
        this.sessionId,
        "second-instance",
        JSON.stringify({ args, cwd: "" }),
      );
      if (args.length === 0) {
        this.mod.nshDesktopEvent(this.sessionId, "reopen", "{}");
      }
    } catch {}
  };

  private constructor(
    mod: NshNativeModule,
    uiContext: UIContext,
    abilityContext: common.UIAbilityContext,
    mainWindow: window.Window,
    windowName: string,
  ) {
    this.windowName = windowName;
    this.mod = mod;
    this.abilityContext = abilityContext;
    this.windowStage = abilityContext.windowStage;
    this.mainWindow = mainWindow;
    try {
      this.appContext = abilityContext.getApplicationContext();
    } catch {}

    let windowId = 0;
    try {
      windowId = mainWindow.getWindowProperties().id;
    } catch {}
    this.windowId = windowId;

    this.runtimeContext = new ComponentRuntimeContext(uiContext, mod);

    let screenReader = false;
    try {
      screenReader = accessibility.isScreenReaderOpenSync();
    } catch {}

    let reduceMotion: boolean | undefined = undefined;
    if (deviceInfo.sdkApiVersion >= 23) {
      try {
        reduceMotion = accessibility.isAnimationReduceEnabledSync();
      } catch {}
    }

    const config = abilityContext.config;
    const language = config?.language || i18n.System.getSystemLanguage();
    const localeDetails = readSystemLocaleDetails();
    let pixelRatio = uiContext.vp2px(1);
    const screen = readWindowDisplay(mainWindow);
    if (screen !== undefined && screen.densityPixels > 0) {
      pixelRatio = screen.densityPixels;
    }
    if (pixelRatio > 0) {
      pixelRatio = Math.round(pixelRatio * 10000) / 10000;
    }
    const lifecycle = mainWindow.isWindowShowing()
      ? mainWindow.isFocused()
        ? "active"
        : "inactive"
      : "background";
    this.systemColorMode = config?.colorMode ?? -1;
    this.lastFontSizeScale = config?.fontSizeScale ?? 1.0;
    this.lastLanguage = language;
    this.fontId = config?.fontId ?? "";
    const platformProviders = getPlatformProviders();
    const share = createShare();
    this.share = share;
    const location = createLocation(abilityContext);
    this.location = location;
    let photos: PhotosDriver | undefined = undefined;
    try {
      photos = createPhotos(
        abilityContext,
        (): void => {
          if (!this.closed) {
            try {
              this.mod.nshPhotosChangeEvent(this.sessionId);
            } catch {}
          }
        },
        (asked?: boolean, observing?: boolean): void => {
          if (!this.closed) {
            try {
              this.mod.nshPhotosSyncState(this.sessionId, asked, observing);
            } catch {}
          }
        },
      );
    } catch {}
    this.photos = photos;
    const push = createPush(abilityContext);
    let pushAvailable = false;
    if (push !== undefined) {
      try {
        pushAvailable = platformProviders.push.isAvailable() === true;
      } catch {
        pushAvailable = false;
      }
    }
    try {
      this.sessionId = mod.nshCreateSession(
        {
          shareAvailable: share !== undefined && platformProviders.share.isAvailable(),
          speechAvailable: platformProviders.speech.isAvailable(),
          locationAvailable: location?.isAvailable() ?? false,
          locationAsked: location?.wasAsked() ?? false,
          locationStatus: location?.queryStatus(),
          cameraPickerAvailable: isCameraPickerAvailable(),
          photosAvailable: photos?.isAvailable() ?? false,
          photosAsked: photos?.hasAsked() ?? false,
          pushAvailable,
          sdkApiVersion: deviceInfo.sdkApiVersion,
          deviceType: deviceInfo.deviceType ?? "phone",
          cacheDir: abilityContext.cacheDir,
          filesDir: abilityContext.filesDir,
          colorMode: this.systemColorMode,
          fontSizeScale: this.lastFontSizeScale,
          language,
          languages: localeDetails.languages,
          timeZone: localeDetails.timeZone,
          regionalLocale: localeDetails.regionalLocale,
          is24HourClock: localeDetails.is24HourClock,
          rtl: i18n.isRTL(language),
          pixelRatio,
          maxRefreshRate: maximumRefreshRate(mainWindow),
          lifecycle,
          screenReader,
          reduceMotion,
        },
        windowId,
        abilityContext.resourceManager,
        (batch: Batch): void => {
          if (!this.closed) {
            this.plugin.apply(batch, this.runtimeContext);
          }
        },
        (command: HostCommandPayload): void => {
          this.handleHostCommand(command);
        },
        (context: TabBarContext): object => {
          if (context.name === "nsh/menu-button") {
            return new NativeMenuButton(uiContext, context, this.mobileMenus, this.colorMode);
          }
          if (context.name === "nsh/context-menu") {
            return new NativeContextMenu(uiContext, context, this.mobileMenus, this.colorMode);
          }
          return new NativeTabBar(uiContext, context, this.tabBars, this.colorMode);
        },
        (callbacks: FrameCallbacks): ((request: FrameRequest) => void) =>
          createFrameSource(uiContext, callbacks),
        (platformWindowId: number): number | undefined =>
          this.queryWindowDisplayId(platformWindowId),
      );
    } catch (error) {
      try {
        share?.close();
      } catch {}
      try {
        location?.close();
      } catch {}
      try {
        photos?.close();
      } catch {}
      try {
        push?.close();
      } catch {}
      throw error instanceof Error ? error : new Error(String(error));
    }

    let system: NativeSystem | null = null;
    try {
      system = new NativeSystem(uiContext, abilityContext, (key: number, event: SystemReply): void => {
        if (this.closed) {
          closeHostPastedFilesFds(event.pastedFiles);
          return;
        }
        this.mod.nshServiceEvent(this.sessionId, key, event);
      });
      this.system = system;
      this.speech = createSpeech(abilityContext);
      this.camera = createCamera(abilityContext);
      this.push = push;
      this.picker = createPicker();
      this.isDesktop = isDesktopDevice(deviceInfo.deviceType);
      this.customIme = new CustomImeController(
        (token: number, nodeId: number, kind: string, text: string, count: number): void => {
          if (!this.closed) {
            try {
              this.mod.nshCustomImeEvent(this.sessionId, token, nodeId, kind, text, count);
            } catch {}
          }
        },
      );
      this.customIme.setHostActive(lifecycle === "active");
      this.runtimeContext.setEditorFocusHandler((focused: boolean): void => {
        this.customIme.setNativeEditorFocused(focused);
      });
      if (this.isDesktop) {
        this.desktop = new NativeDesktop(
          uiContext,
          abilityContext,
          mainWindow,
          (kind: string, payload: string): void => {
            if (!this.closed) {
              this.mod.nshDesktopEvent(this.sessionId, kind, payload);
            }
          },
          (windowId: number, content: NodeContent, platformWindowId: number): boolean => {
            if (this.closed) {
              return false;
            }
            try {
              return this.mod.nshAttachSubWindow(this.sessionId, windowId, content, platformWindowId);
            } catch (error) {
              console.error(`[NSH] attachSubWindow(${windowId}) failed: ${String(error)}`);
              return false;
            }
          },
          (): void => {
            this.syncWindowMetrics();
          },
          (targetId: number, content: FrameNode | null): boolean =>
            this.runtimeContext.attachNativeNode(targetId, content),
          (targetId: number): boolean => this.runtimeContext.retireNativeNode(targetId),
          (): void => {
            if (!this.closed && this.desktop !== undefined && !this.desktop.isMainWindowVisible()) {
              this.onLifecycleChanged(this.resolveEffectiveLifecycle());
            }
          },
        );
        this.runtimeContext.setFocusHandler((componentId: string): boolean =>
          this.desktop?.requestComponentFocus(componentId) ?? false,
        );
        this.runtimeContext.setUIContextResolver((componentId: string): UIContext | undefined =>
          this.desktop?.resolveComponentUIContext(componentId),
        );
        this.runtimeContext.setWindowUIContextResolver((windowId: number): UIContext | undefined =>
          this.desktop?.getSubWindowUIContext(windowId),
        );
        this.runtimeContext.setWindowDisplayIdResolver(
          (platformWindowId: number): number | undefined =>
            this.queryWindowDisplayId(platformWindowId),
        );
        try {
          abilityContext.eventHub.on("nsh.secondInstance", this.onSecondInstance);
          abilityContext.eventHub.on("nsh.notificationPress", this.onNotificationPress);
        } catch {}
      }
      this.bindWindowListeners();
      this.subscribeLifecycleListeners();
      this.subscribeAccessibility();
      this.location?.observeEnabledChange((enabled: boolean): void => {
        if (!this.closed) {
          try {
            this.mod.nshLocationEnabledEvent(this.sessionId, enabled);
          } catch {}
        }
      });
      this.location?.observeStatusChange?.((status?: string): void => {
        if (!this.closed) {
          try {
            this.mod.nshLocationStatusEvent(this.sessionId, status);
          } catch {}
        }
      });
      this.syncWindowMetrics();
    } catch (error) {
      this.closed = true;
      this.activeShares.clear();
      try {
        this.share?.close();
      } catch {}
      try {
        this.speech?.close();
      } catch {}
      try {
        this.desktop?.close();
      } catch {}
      try {
        this.location?.close();
      } catch {}
      try {
        this.photos?.close();
      } catch {}
      try {
        this.speech?.close();
      } catch {}
      try {
        push?.close();
      } catch {}
      try {
        system?.close();
      } catch {}
      try {
        this.mod.nshCloseSession(this.sessionId);
      } catch {}
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  static bind(uiContext: UIContext): number {
    const mod = getNativeModule();
    if (!uiContext || typeof uiContext.isAvailable !== "function" || !uiContext.isAvailable()) {
      throw new Error("NshSurface requires an available UIContext");
    }
    const windowName = uiContext.getWindowName() ?? "";
    if (!windowName) {
      throw new Error("OHOS UIContext does not have an associated window name");
    }
    const existing = HostSession.windows.get(windowName);
    if (existing !== undefined) {
      existing.syncWindowMetrics();
      return existing.sessionId;
    }
    const abilityContext = uiContext.getHostContext() as common.UIAbilityContext | undefined;
    if (
      !abilityContext ||
      typeof abilityContext.cacheDir !== "string" ||
      !abilityContext.resourceManager
    ) {
      throw new Error("OHOS UIContext is not bound to a UIAbilityContext");
    }
    let mainWindow: window.Window | undefined = undefined;
    try {
      mainWindow = window.findWindow(windowName);
    } catch {}
    if (!mainWindow && abilityContext.windowStage !== undefined) {
      try {
        const candidate = abilityContext.windowStage.getMainWindowSync();
        if (candidate.getUIContext().getWindowName() === windowName) {
          mainWindow = candidate;
        }
      } catch {}
    }
    if (!mainWindow) {
      throw new Error(`OHOS window '${windowName}' could not be resolved from UIContext`);
    }
    const session = new HostSession(mod, uiContext, abilityContext, mainWindow, windowName);
    HostSession.windows.set(windowName, session);
    return session.sessionId;
  }

  matchesAbility(context: common.UIAbilityContext): boolean {
    return this.abilityContext === context;
  }

  matchesWindowStage(context: common.UIAbilityContext, stage: window.WindowStage): boolean {
    return (
      this.abilityContext === context &&
      (this.windowStage === undefined || this.windowStage === stage)
    );
  }

  onLifecycleChanged(lifecycle: string): void {
    if (this.closed) {
      return;
    }
    this.customIme.setHostActive(lifecycle === "active");
    if (lifecycle !== "active") {
      this.customIme.detach(false);
    } else {
      this.photos?.syncPermissionState();
    }
    if (lifecycle === "active" && this.location !== undefined) {
      try {
        this.mod.nshLocationStatusEvent(this.sessionId, this.location.queryStatus());
      } catch {}
    }
    try {
      this.mod.nshSetLifecycle(this.sessionId, lifecycle);
    } catch (error) {
      this.mod.nshReportHostError(this.sessionId, `OHOS lifecycle update: ${String(error)}`);
    }
  }

  onMemoryLevel(level: AbilityConstant.MemoryLevel): void {
    if (this.closed) {
      return;
    }
    try {
      this.mod.nshMemoryPressure?.(this.sessionId, level);
    } catch {}
  }

  onConfigurationUpdated(newConfig: Configuration): void {
    if (this.closed) {
      return;
    }
    try {
      if (newConfig.colorMode !== undefined) {
        this.systemColorMode = newConfig.colorMode;
      }
      if (newConfig.fontSizeScale !== undefined && newConfig.fontSizeScale > 0) {
        this.lastFontSizeScale = newConfig.fontSizeScale;
      }
      if (newConfig.language !== undefined && newConfig.language.length > 0) {
        this.lastLanguage = newConfig.language;
      }
      let fontChanged = false;
      if (newConfig.fontId !== undefined && newConfig.fontId !== this.fontId) {
        this.fontId = newConfig.fontId;
        fontChanged = true;
      }
      const localeDetails = readSystemLocaleDetails();
      const language = this.lastLanguage || i18n.System.getSystemLanguage();
      this.mod.nshUpdateConfig(
        this.sessionId,
        this.systemColorMode,
        this.lastFontSizeScale,
        language,
        i18n.isRTL(language),
        deviceInfo.deviceType,
        Math.round(this.runtimeContext.getUIContext().vp2px(1) * 10000) / 10000,
        localeDetails.languages,
        localeDetails.timeZone,
        localeDetails.regionalLocale,
        localeDetails.is24HourClock,
        fontChanged,
      );
      this.tabBars.forEach((bar: NativeTabBar): void => bar.refresh());
      this.mobileMenus.forEach((menu: MobileMenuHost): void => menu.refresh());
    } catch {}
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    HostSession.windows.delete(this.windowName);
    if (this.colorMode !== ThemeColorMode.SYSTEM) {
      try {
        this.appContext?.setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET);
      } catch {}
    }
    this.tabBars.clear();
    this.mobileMenus.clear();
    if (this.isDesktop) {
      try {
        this.abilityContext.eventHub.off("nsh.secondInstance", this.onSecondInstance);
        this.abilityContext.eventHub.off("nsh.notificationPress", this.onNotificationPress);
      } catch {}
    }
    try {
      this.desktop?.close();
    } catch {}
    this.activeShares.clear();
    try {
      this.share?.close();
    } catch {}
    try {
      this.speech?.close();
    } catch {}
    try {
      this.location?.close();
    } catch {}
    try {
      this.camera?.close();
    } catch {}
    try {
      this.photos?.close();
    } catch {}
    try {
      this.push?.close();
    } catch {}
    try {
      this.system.close();
    } catch {}
    try {
      this.updateCursor("auto");
    } catch {}
    try {
      this.updateSystemBars();
    } catch {}
    try {
      this.updateOrientations(0);
    } catch {}

    if (this.windowStage !== undefined) {
      try {
        this.windowStage.off("windowStageEvent", this.onWindowStageEvent);
      } catch {}
    }

    try {
      this.mainWindow.off("avoidAreaChange", this.onAvoidAreaChange);
    } catch {}
    try {
      this.mainWindow.off("windowSizeChange", this.onWindowSizeChange);
    } catch {}
    try {
      this.mainWindow.off("keyboardHeightChange", this.onKeyboardHeightChange);
      this.mainWindow.off("keyboardWillShow", this.onKeyboardWillChange);
      this.mainWindow.off("keyboardWillHide", this.onKeyboardWillChange);
    } catch {}
    if (this.foldStatusHandler !== undefined) {
      try {
        display.off("foldStatusChange", this.foldStatusHandler);
      } catch {}
      this.foldStatusHandler = undefined;
    }

    if (this.appContext !== undefined) {
      if (this.envCallbackId !== undefined) {
        try {
          this.appContext.off("environment", this.envCallbackId);
        } catch {}
        this.envCallbackId = undefined;
      }
      if (this.lifecycleCallbackId !== undefined) {
        try {
          this.appContext.off("abilityLifecycle", this.lifecycleCallbackId);
        } catch {}
        this.lifecycleCallbackId = undefined;
      }
    }

    if (this.screenReaderHandler !== undefined) {
      try {
        accessibility.off("screenReaderStateChange", this.screenReaderHandler);
      } catch {}
      this.screenReaderHandler = undefined;
    }
    if (deviceInfo.sdkApiVersion >= 23 && this.reduceMotionHandler !== undefined) {
      try {
        accessibility.offAnimationReduceStateChange(this.reduceMotionHandler);
      } catch {}
      this.reduceMotionHandler = undefined;
    }

    try {
      this.customIme.close();
    } catch {}
    try {
      this.plugin.dispose(this.runtimeContext);
    } catch {}
    this.runtimeContext.deactivate();
    void this.plugin.settled();

    try {
      this.mod.nshCloseSession(this.sessionId);
    } catch {}
  }

  private bindWindowListeners(): void {
    if (this.windowStage !== undefined) {
      try {
        this.windowStage.on("windowStageEvent", this.onWindowStageEvent);
      } catch {}
    }
    try {
      this.mainWindow.on("avoidAreaChange", this.onAvoidAreaChange);
    } catch {}
    try {
      this.mainWindow.on("windowSizeChange", this.onWindowSizeChange);
    } catch {}
    try {
      this.mainWindow.on("keyboardHeightChange", this.onKeyboardHeightChange);
      this.mainWindow.on("keyboardWillShow", this.onKeyboardWillChange);
      this.mainWindow.on("keyboardWillHide", this.onKeyboardWillChange);
    } catch {}
    try {
      if (display.isFoldable()) {
        const handler = (_status: display.FoldStatus): void => {
          this.syncWindowMetrics();
        };
        display.on("foldStatusChange", handler);
        this.foldStatusHandler = handler;
      }
    } catch {}
  }

  private subscribeLifecycleListeners(): void {
    const appCtx = this.appContext;
    if (!appCtx) {
      return;
    }
    try {
      this.envCallbackId = appCtx.on("environment", new HostEnvironmentListener(this));
    } catch {}
    try {
      this.lifecycleCallbackId = appCtx.on("abilityLifecycle", new HostLifecycleListener(this));
    } catch {}
  }

  private subscribeAccessibility(): void {
    const srHandler = (enabled: boolean): void => {
      if (!this.closed) {
        try {
          this.mod.nshUpdateAccessibility(this.sessionId, enabled, undefined);
        } catch {}
      }
    };
    try {
      accessibility.on("screenReaderStateChange", srHandler);
      this.screenReaderHandler = srHandler;
    } catch {}

    if (deviceInfo.sdkApiVersion >= 23) {
      const rmHandler = (enabled: boolean): void => {
        if (!this.closed) {
          try {
            this.mod.nshUpdateAccessibility(this.sessionId, undefined, enabled);
          } catch {}
        }
      };
      try {
        accessibility.onAnimationReduceStateChange(rmHandler);
        this.reduceMotionHandler = rmHandler;
      } catch {}
    }
  }

  private syncWindowMetrics(): void {
    if (this.closed) {
      return;
    }
    const visual: AvoidAreaPayload[] = [
      safeAvoidArea(this.mainWindow, window.AvoidAreaType.TYPE_SYSTEM),
      safeAvoidArea(this.mainWindow, window.AvoidAreaType.TYPE_CUTOUT),
      safeAvoidArea(this.mainWindow, window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR),
    ];
    const keyboard = safeAvoidArea(this.mainWindow, window.AvoidAreaType.TYPE_KEYBOARD);
    const size = readWindowSize(this.mainWindow);
    const creases = readFoldCreases(this.mainWindow);
    try {
      this.mod.nshUpdateWindow(
        this.sessionId,
        this.windowId,
        visual,
        keyboard,
        maximumRefreshRate(this.mainWindow),
        size.width,
        size.height,
        creases,
      );
    } catch {}
  }

  private queryWindowDisplayId(platformWindowId: number): number | undefined {
    if (this.closed) {
      return undefined;
    }
    if (this.desktop !== undefined) {
      return this.desktop.queryWindowDisplayId(platformWindowId);
    }
    if (platformWindowId === 0 || platformWindowId === this.windowId) {
      try {
        const id = this.mainWindow.getWindowProperties().displayId;
        if (id !== undefined && Number.isFinite(id) && id >= 0) {
          return Math.trunc(id);
        }
      } catch {}
    }
    return undefined;
  }

  private bundleName(): string {
    return (
      this.abilityContext.abilityInfo?.bundleName ?? this.appContext?.applicationInfo?.name ?? ""
    );
  }

  private moduleName(): string {
    const name = this.abilityContext.abilityInfo?.moduleName;
    return typeof name === "string" && name.length > 0 ? name : "entry";
  }

  private updateSystemBars(command?: HostCommandPayload): void {
    if (this.isDesktop) {
      return;
    }
    // Keep restoration ordered after outstanding writes, including when a
    // surface stops while a window API promise is still pending.
    this.barsWork = this.barsWork
      .then(async (): Promise<void> => {
        if (command === undefined) {
          const saved = this.savedBars;
          if (saved === undefined) {
            return;
          }
          this.savedBars = undefined;
          await this.mainWindow.setWindowSystemBarProperties(saved);
          await this.mainWindow.setSpecificSystemBarEnabled("status", this.savedStatusVisible);
          await this.mainWindow.setSpecificSystemBarEnabled(
            "navigationIndicator",
            this.savedNavigationVisible,
          );
          return;
        }
        if (this.savedBars === undefined) {
          this.savedBars = this.mainWindow.getWindowSystemBarProperties();
          this.savedStatusVisible = safeAvoidArea(
            this.mainWindow,
            window.AvoidAreaType.TYPE_SYSTEM,
          ).visible;
          this.savedNavigationVisible = safeAvoidArea(
            this.mainWindow,
            window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR,
          ).visible;
        }
        if (command.kind === "video-fullscreen") {
          await this.mainWindow.setSpecificSystemBarEnabled(
            "status",
            command.enabled ? false : this.savedStatusVisible,
          );
          await this.mainWindow.setSpecificSystemBarEnabled(
            "navigationIndicator",
            command.enabled ? false : this.savedNavigationVisible,
          );
        } else {
          await this.mainWindow.setSpecificSystemBarEnabled(
            "status",
            command.enabled ?? true,
            command.animated ?? false,
          );
          await this.mainWindow.setWindowSystemBarProperties({
            statusBarContentColor: command.lightContent ? "#FFFFFFFF" : "#FF000000",
          });
        }
      })
      .catch((error: Error): void => {
        if (!this.closed) {
          this.mod.nshReportHostError(this.sessionId, `OHOS system bar update: ${String(error)}`);
        }
      });
  }

  private updateOrientations(bits: number): void {
    if (this.isDesktop) {
      return;
    }
    const mask = bits & 0x0f;
    // Serialize orientation transitions in arrival order so a restore never
    // races ahead of an earlier page restriction.
    this.orientationWork = this.orientationWork
      .then(async (): Promise<void> => {
        if (mask === 0) {
          const saved = this.savedOrientation;
          if (saved === undefined) {
            return;
          }
          this.savedOrientation = undefined;
          await this.mainWindow.setPreferredOrientation(saved);
          return;
        }
        if (this.savedOrientation === undefined) {
          try {
            this.savedOrientation = this.mainWindow.getPreferredOrientation();
          } catch {
            this.savedOrientation = window.Orientation.UNSPECIFIED;
          }
        }
        const target = resolvePreferredOrientation(mask);
        await this.mainWindow.setPreferredOrientation(target);
      })
      .catch((error: Error): void => {
        if (!this.closed) {
          this.mod.nshReportHostError(
            this.sessionId,
            `OHOS preferred orientation update: ${String(error)}`,
          );
        }
      });
  }

  private updateCursor(name: string, windowId?: number): void {
    try {
      const controller = this.runtimeContext.getUIContext().getCursorController();
      if (name === "none") {
        if (this.savedPointerVisible === undefined) {
          this.savedPointerVisible = pointer.isPointerVisibleSync();
        }
        pointer.setPointerVisibleSync(false);
        return;
      }
      if (this.savedPointerVisible !== undefined) {
        pointer.setPointerVisibleSync(this.savedPointerVisible);
        this.savedPointerVisible = undefined;
      }
      let style: pointer.PointerStyle;
      switch (name) {
        case "default":
          style = pointer.PointerStyle.DEFAULT;
          break;
        case "pointer":
          style = pointer.PointerStyle.HAND_POINTING;
          break;
        case "text":
          style = pointer.PointerStyle.TEXT_CURSOR;
          break;
        case "wait":
          style = pointer.PointerStyle.LOADING;
          break;
        case "progress":
          style = pointer.PointerStyle.RUNNING;
          break;
        case "help":
          style = pointer.PointerStyle.HELP;
          break;
        case "crosshair":
          style = pointer.PointerStyle.CROSS;
          break;
        case "move":
          style = pointer.PointerStyle.MOVE;
          break;
        case "grab":
          style = pointer.PointerStyle.HAND_OPEN;
          break;
        case "grabbing":
          style = pointer.PointerStyle.HAND_GRABBING;
          break;
        case "not-allowed":
          style = pointer.PointerStyle.CURSOR_FORBID;
          break;
        case "zoom-in":
          style = pointer.PointerStyle.ZOOM_IN;
          break;
        case "zoom-out":
          style = pointer.PointerStyle.ZOOM_OUT;
          break;
        case "col-resize":
          style = pointer.PointerStyle.RESIZE_LEFT_RIGHT;
          break;
        case "row-resize":
          style = pointer.PointerStyle.RESIZE_UP_DOWN;
          break;
        case "ew-resize":
          style = pointer.PointerStyle.WEST_EAST;
          break;
        case "ns-resize":
          style = pointer.PointerStyle.NORTH_SOUTH;
          break;
        case "n-resize":
          style = pointer.PointerStyle.NORTH;
          break;
        case "e-resize":
          style = pointer.PointerStyle.EAST;
          break;
        case "s-resize":
          style = pointer.PointerStyle.SOUTH;
          break;
        case "w-resize":
          style = pointer.PointerStyle.WEST;
          break;
        case "ne-resize":
          style = pointer.PointerStyle.NORTH_EAST;
          break;
        case "nw-resize":
          style = pointer.PointerStyle.NORTH_WEST;
          break;
        case "se-resize":
          style = pointer.PointerStyle.SOUTH_EAST;
          break;
        case "sw-resize":
          style = pointer.PointerStyle.SOUTH_WEST;
          break;
        case "nwse-resize":
          style = pointer.PointerStyle.NORTH_WEST_SOUTH_EAST;
          break;
        case "nesw-resize":
          style = pointer.PointerStyle.NORTH_EAST_SOUTH_WEST;
          break;
        default:
          if (windowId !== undefined) {
            this.desktop?.updateWindowCursor(windowId, undefined);
          } else {
            controller.restoreDefault();
          }
          return;
      }
      if (windowId !== undefined) {
        this.desktop?.updateWindowCursor(windowId, style);
      } else {
        controller.setCursor(style);
      }
    } catch {
      // Touch-only Phone devices without pointer hardware may throw 801 on pointer APIs.
    }
  }

  private handleHostCommand(command: HostCommandPayload): void {
    if (command.kind === "push-background-complete") {
      this.push?.completeBackground(command.openId ?? 0, command.text ?? "noData");
      return;
    }
    if (this.closed) {
      return;
    }

    if (command.kind === "back") {
      // Programmatic router back resumes the host's default return without
      // re-entering the page's onBackPress and its NSH BackHandler listeners.
      this.runtimeContext.getUIContext().getRouter().back();
      return;
    }
    if (command.kind === "ui-task") {
      this.mod.nshRunUiTask(
        this.sessionId,
        command.openId ?? 0,
        this.runtimeContext.getUIContext(),
        this.bundleName(),
        this.moduleName(),
      );
      return;
    }
    if (command.kind === "ability-start-for-result") {
      const requestId = command.openId ?? 0;
      startAbilityForResult(
        this.abilityContext,
        command.text ?? "{}",
        (ok: boolean, payload?: string, code?: number, message?: string): void => {
          if (!this.closed) {
            this.mod.nshAbilityResult(this.sessionId, requestId, ok, payload, code, message);
          }
        },
      );
      return;
    }
    if (command.kind === "system") {
      this.system
        .execute(command.openId ?? 0, command.system ?? { op: "" })
        .catch((error: Error) => console.error(`NSH system: ${error}`));
      return;
    }
    if (command.kind === "system-cancel") {
      this.system.cancel(command.openId ?? 0);
      return;
    }
    if (command.kind === "share-show") {
      const key = command.openId ?? 0;
      const sendReply = (reply: SystemReply): void => {
        if (!this.closed && this.activeShares.delete(key)) {
          try {
            this.mod.nshShareEvent(this.sessionId, key, reply);
          } catch {}
        }
      };
      if (!this.share) {
        if (!this.closed) {
          try {
            this.mod.nshShareEvent(this.sessionId, key, {
              phase: "unavailable",
              error: "this platform has no share sheet",
              code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
            });
          } catch {}
        }
        return;
      }
      let anchor: NshShareAnchor | undefined = undefined;
      if (command.elementId !== undefined && command.elementId > 0) {
        try {
          const rect = this.mod.nshQueryNodeWindowBounds(
            this.sessionId,
            command.elementId,
            command.surfaceId,
          );
          if (rect !== undefined && rect !== null) {
            anchor = {
              x: rect.left,
              y: rect.top,
              width: rect.width,
              height: rect.height,
            };
          }
        } catch {}
      }
      this.activeShares.add(key);
      this.share
        .show(
          this.abilityContext,
          key,
          command.system ?? { op: "share" },
          (): boolean => !this.closed && this.activeShares.has(key),
          anchor,
        )
        .then((reply: SystemReply): void => sendReply(reply))
        .catch((error: Object): void => {
          const carrier = error as ShareErrorCarrier;
          const numericCode =
            typeof carrier?.code === "number" && Number.isFinite(carrier.code)
              ? carrier.code
              : undefined;
          const stringCode =
            typeof carrier?.code === "string" && carrier.code.length > 0
              ? carrier.code
              : undefined;
          sendReply({
            error: formatShareError(error),
            code:
              stringCode ??
              (numericCode === 801 ? "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" : "ERR_NSH_HOST_ERROR"),
          });
        });
      return;
    }
    if (command.kind === "share-cancel") {
      const key = command.openId ?? 0;
      this.activeShares.delete(key);
      try {
        this.share?.cancel(key);
      } catch {}
      return;
    }
    if (command.kind === "speech-start") {
      const key = command.openId ?? 0;
      if (this.speech) {
        this.speech
          .start(key, command.text, command.enabled ?? true, (event: SpeechReply): void => {
            if (!this.closed) {
              this.mod.nshSpeechEvent(this.sessionId, key, event);
            }
          })
          .catch((error: Error) => console.error(`NSH speech start: ${error}`));
      } else if (!this.closed) {
        this.mod.nshSpeechEvent(this.sessionId, key, { phase: "end", error: "unavailable" });
      }
      return;
    }
    if (command.kind === "speech-stop") {
      this.speech
        ?.stop(command.openId ?? 0, false)
        .catch((error: Error) => console.error(`NSH speech stop: ${error}`));
      return;
    }
    if (command.kind === "speech-abort") {
      this.speech
        ?.stop(command.openId ?? 0, true)
        .catch((error: Error) => console.error(`NSH speech abort: ${error}`));
      return;
    }
    if (command.kind === "location-request-permission") {
      const key = command.openId ?? 0;
      if (this.location) {
        this.location
          .requestPermission(
            key,
            (asked: boolean, prompted: boolean, status?: string): void => {
              if (!this.closed) {
                this.mod.nshLocationPermissionEvent(this.sessionId, key, asked, prompted, status);
              }
            },
          )
          .catch((error: Error): void => {
            console.error(`NSH location permission: ${error}`);
            if (!this.closed) {
              this.mod.nshLocationPermissionEvent(
                this.sessionId,
                key,
                this.location?.wasAsked() ?? false,
                false,
                this.location?.queryStatus(),
              );
            }
          });
      } else if (!this.closed) {
        this.mod.nshLocationPermissionEvent(this.sessionId, key, false, false, undefined);
      }
      return;
    }
    if (command.kind === "camera-take-photo") {
      const key = command.openId ?? 0;
      const savePath = command.text ?? "";
      if (this.camera) {
        this.camera
          .takePhoto(
            key,
            savePath,
            (): boolean => this.closed,
            (event: CameraReply): void => {
              if (!this.closed) {
                this.mod.nshCameraEvent(this.sessionId, key, event.phase, event.file, event.error);
              }
            },
          )
          .catch((error: Error) => {
            console.error(`NSH camera takePhoto: ${error}`);
            if (!this.closed) {
              this.mod.nshCameraEvent(this.sessionId, key, "failed", undefined, String(error));
            }
          });
      } else if (!this.closed) {
        this.mod.nshCameraEvent(this.sessionId, key, "unavailable", undefined, undefined);
      }
      return;
    }
    if (command.kind === "camera-cancel") {
      this.camera?.cancel(command.openId ?? 0);
      return;
    }
    if (command.kind === "photos-observe") {
      const observing = this.photos?.observe() ?? false;
      if (!observing && !this.closed) {
        try {
          this.mod.nshPhotosSyncState(this.sessionId, undefined, false);
        } catch {}
      }
      return;
    }
    if (command.kind === "photos-cancel") {
      this.photos?.cancel(command.openId ?? 0);
      return;
    }
    if (command.kind === "photos-request-access") {
      const requestId = command.openId ?? 0;
      if (this.photos) {
        this.photos
          .requestAccess((reply: PhotosAccessReply): void => {
            if (!this.closed) {
              try {
                this.mod.nshPhotosAccessResult(
                  this.sessionId,
                  requestId,
                  reply.granted,
                  reply.asked,
                  reply.observing,
                );
              } catch (error) {
                console.error(`NSH photos access delivery: ${String(error)}`);
                try {
                  this.mod.nshPhotosAccessResult(
                    this.sessionId,
                    requestId,
                    false,
                    this.photos?.hasAsked() ?? false,
                    undefined,
                  );
                } catch {}
              }
            }
          })
          .catch((error: Error): void => {
            console.error(`NSH photos requestAccess: ${error}`);
            if (!this.closed) {
              try {
                this.mod.nshPhotosAccessResult(
                  this.sessionId,
                  requestId,
                  false,
                  this.photos?.hasAsked() ?? false,
                  undefined,
                );
              } catch {}
            }
          });
      } else if (!this.closed) {
        this.mod.nshPhotosAccessResult(this.sessionId, requestId, false, false, undefined);
      }
      return;
    }
    if (command.kind === "photos-recent") {
      const requestId = command.openId ?? 0;
      const limit = command.limit ?? 30;
      if (this.photos) {
        this.photos
          .recent(requestId, limit, (reply: PhotosRecentReply): void => {
            if (!this.closed) {
              try {
                this.mod.nshPhotosRecentResult(
                  this.sessionId,
                  requestId,
                  reply.assets,
                  reply.errorCode,
                  reply.errorKind,
                  reply.errorMessage,
                );
              } catch (error) {
                console.error(`NSH photos recent delivery: ${String(error)}`);
                try {
                  this.mod.nshPhotosRecentResult(
                    this.sessionId,
                    requestId,
                    undefined,
                    undefined,
                    "failed",
                    String(error),
                  );
                } catch {}
              }
            }
          })
          .catch((error: Error): void => {
            console.error(`NSH photos recent: ${error}`);
            if (!this.closed) {
              try {
                this.mod.nshPhotosRecentResult(
                  this.sessionId,
                  requestId,
                  undefined,
                  undefined,
                  "failed",
                  String(error),
                );
              } catch {}
            }
          });
      } else if (!this.closed) {
        this.mod.nshPhotosRecentResult(
          this.sessionId,
          requestId,
          undefined,
          undefined,
          "unavailable",
          "there is no photo library to read here",
        );
      }
      return;
    }
    if (command.kind === "photos-thumbnail") {
      const requestId = command.openId ?? 0;
      const id = command.text ?? "";
      const maxDim = command.limit ?? 256;
      if (this.photos) {
        this.photos
          .thumbnail(requestId, id, maxDim, (reply: PhotosReadReply): void => {
            if (!this.closed) {
              try {
                this.mod.nshPhotosReadResult(this.sessionId, requestId, reply);
              } catch (error) {
                console.error(`NSH photos thumbnail delivery: ${String(error)}`);
                try {
                  this.mod.nshPhotosReadResult(this.sessionId, requestId, {
                    errorKind: "failed",
                    errorMessage: String(error),
                  });
                } catch {}
              }
            }
          })
          .catch((error: Error): void => {
            console.error(`NSH photos thumbnail: ${error}`);
            if (!this.closed) {
              try {
                this.mod.nshPhotosReadResult(this.sessionId, requestId, {
                  errorKind: "failed",
                  errorMessage: String(error),
                });
              } catch {}
            }
          });
      } else if (!this.closed) {
        this.mod.nshPhotosReadResult(this.sessionId, requestId, {
          errorKind: "unavailable",
          errorMessage: "there is no photo library to read here",
        });
      }
      return;
    }
    if (command.kind === "photos-load") {
      const requestId = command.openId ?? 0;
      const id = command.text ?? "";
      if (this.photos) {
        this.photos
          .load(requestId, id, (reply: PhotosReadReply): void => {
            if (!this.closed) {
              try {
                this.mod.nshPhotosReadResult(this.sessionId, requestId, reply);
              } catch (error) {
                console.error(`NSH photos load delivery: ${String(error)}`);
                try {
                  this.mod.nshPhotosReadResult(this.sessionId, requestId, {
                    errorKind: "failed",
                    errorMessage: String(error),
                  });
                } catch {}
              }
            }
          })
          .catch((error: Error): void => {
            console.error(`NSH photos load: ${error}`);
            if (!this.closed) {
              try {
                this.mod.nshPhotosReadResult(this.sessionId, requestId, {
                  errorKind: "failed",
                  errorMessage: String(error),
                });
              } catch {}
            }
          });
      } else if (!this.closed) {
        this.mod.nshPhotosReadResult(this.sessionId, requestId, {
          errorKind: "unavailable",
          errorMessage: "there is no photo library to read here",
        });
      }
      return;
    }
    if (command.kind === "push-register") {
      if (this.push) {
        this.push
          .register()
          .catch((error: Error) => console.error(`NSH push register: ${error}`));
      } else if (!this.closed) {
        try {
          this.mod.nshPushEvent({
            kind: "registration-error",
            error: "push service is unavailable",
          });
        } catch {}
      }
      return;
    }
    if (command.kind === "desktop") {
      this.desktop?.execute(command.text ?? "{}");
      return;
    }
    if (command.kind === "custom-ime") {
      this.customIme.execute(command.text ?? "{}");
      return;
    }
    if (command.kind === "cursor") {
      this.updateCursor(command.text ?? "auto", command.windowId);
      return;
    }
    if (command.kind === "restore-bars") {
      this.updateSystemBars();
      return;
    }
    if (command.kind === "video-fullscreen" || command.kind === "status-bar") {
      this.updateSystemBars(command);
      return;
    }
    if (command.kind === "orientations") {
      this.updateOrientations(command.orientations ?? 0);
      return;
    }
    if (command.kind === "appearance") {
      const mode =
        command.text === "dark"
          ? ThemeColorMode.DARK
          : command.text === "light"
            ? ThemeColorMode.LIGHT
            : ThemeColorMode.SYSTEM;
      if (mode !== this.colorMode) {
        const wasSystem = this.colorMode === ThemeColorMode.SYSTEM;
        this.colorMode = mode;
        const appMode =
          mode === ThemeColorMode.DARK
            ? ConfigurationConstant.ColorMode.COLOR_MODE_DARK
            : mode === ThemeColorMode.LIGHT
              ? ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT
              : ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET;
        try {
          if (wasSystem && mode !== ThemeColorMode.SYSTEM) {
            const currentSystem =
              this.systemColorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK
                ? ConfigurationConstant.ColorMode.COLOR_MODE_DARK
                : ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT;
            if (currentSystem !== appMode) {
              this.appContext?.setColorMode(currentSystem);
            }
          }
          this.appContext?.setColorMode(appMode);
        } catch {}
        this.tabBars.forEach((bar: NativeTabBar): void => bar.setColorMode(mode));
        this.mobileMenus.forEach((menu: MobileMenuHost): void => menu.setColorMode(mode));
        this.desktop?.setColorMode(mode);
        this.system.setColorMode(mode);
        this.runtimeContext.setColorMode(mode);
      }
      return;
    }

    if (command.kind === "accessibility-live") {
      const text = command.text ?? "";
      if (!text) {
        return;
      }
      const bundleName = this.bundleName();
      accessibility
        .sendAccessibilityEvent({
          type: command.polite
            ? "announceForAccessibilityNotInterrupt"
            : "announceForAccessibility",
          bundleName,
          triggerAction: "common",
          textAnnouncedForAccessibility: text,
        })
        .catch((): void => {
          if (command.polite) {
            accessibility
              .sendAccessibilityEvent({
                type: "announceForAccessibility",
                bundleName,
                triggerAction: "common",
                textAnnouncedForAccessibility: text,
              })
              .catch((): void => {});
          }
        });
      return;
    }

    if (command.kind === "accessibility-event") {
      const announcement = command.announcement ?? undefined;
      const elementId = command.elementId;
      const customId =
        command.customId ??
        (elementId !== undefined && elementId !== null ? String(elementId) : undefined);
      accessibility
        .sendAccessibilityEvent({
          type: announcement ? "announceForAccessibility" : "requestFocusForAccessibility",
          bundleName: this.bundleName(),
          triggerAction: "common",
          textAnnouncedForAccessibility: announcement,
          customId,
        })
        .catch((): void => {});
      return;
    }

    if (command.kind === "open-url") {
      const openId = command.openId ?? 0;
      const url = command.url ?? "";
      const finishOpen = (opened: boolean): void => {
        if (!this.closed) {
          try {
            this.mod.nshOpenUrlResult(this.sessionId, openId, opened);
          } catch {}
        }
      };
      if (!url || !/^[A-Za-z][A-Za-z0-9+.-]*:\S+$/.test(url)) {
        finishOpen(false);
        return;
      }
      this.abilityContext
        .openLink(url)
        .then((): void => finishOpen(true))
        .catch((): void => {
          if (this.closed) {
            return;
          }
          this.abilityContext
            .startAbility({
              action: "ohos.want.action.viewData",
              uri: url,
            })
            .then((): void => finishOpen(true))
            .catch((): void => finishOpen(false));
        });
      return;
    }

    if (command.kind === "pick-images") {
      const pickId = command.openId ?? 0;
      const limit = Math.max(1, Math.min(100, command.limit ?? 1));
      const deliver = (files: PickedDescriptor[]): void => {
        try {
          this.mod.nshPickImagesResult(this.sessionId, pickId, files);
        } catch {}
      };
      if (this.picker) {
        this.picker.pickImages(limit, (): boolean => this.closed, deliver);
      } else if (!this.closed) {
        deliver([]);
      }
      return;
    }

    if (command.kind === "pick-files") {
      const pickId = command.openId ?? 0;
      const limit = Math.max(1, Math.min(100, command.limit ?? 1));
      const deliver = (files: PickedDescriptor[]): void => {
        try {
          this.mod.nshPickImagesResult(this.sessionId, pickId, files);
        } catch {}
      };
      if (this.picker) {
        this.picker.pickFiles(
          this.abilityContext,
          limit,
          command.filters,
          (): boolean => this.closed,
          deliver,
        );
      } else if (!this.closed) {
        deliver([]);
      }
    }
  }
}

const nativeHostModule = getNativeModule();
nativeHostModule.nshRegisterSessionBinder(
  deviceInfo.sdkApiVersion,
  (uiContext: UIContext): number => HostSession.bind(uiContext),
  (options: NativeAlertOptions): (() => void) =>
    showNativeAlert(HostSession.resolveAlertOptions(options)),
);

interface WindowPixelSize {
  width: number;
  height: number;
}

function readWindowDisplay(mainWindow: window.Window): display.Display | undefined {
  let id: number | undefined = undefined;
  try {
    id = mainWindow.getWindowProperties().displayId;
  } catch {}
  if (id !== undefined) {
    try {
      return display.getDisplayByIdSync(id);
    } catch {}
  }
  try {
    return display.getDefaultDisplaySync();
  } catch {
    return undefined;
  }
}

interface LiveCreaseDisplay {
  getLiveCreaseRegion?: () => display.FoldCreaseRegion;
}

function readFoldCreases(mainWindow: window.Window): AvoidRectPayload[] {
  const out: AvoidRectPayload[] = [];
  try {
    if (!display.isFoldable()) {
      return out;
    }
    const screen = readWindowDisplay(mainWindow);
    let region: display.FoldCreaseRegion | undefined = undefined;
    if (
      screen !== undefined &&
      deviceInfo.sdkApiVersion >= 20 &&
      typeof (screen as LiveCreaseDisplay).getLiveCreaseRegion === "function"
    ) {
      try {
        region = (screen as LiveCreaseDisplay).getLiveCreaseRegion!();
      } catch {}
    }
    if (region === undefined) {
      region = display.getCurrentFoldCreaseRegion();
    }
    const rects = region?.creaseRects ?? [];
    if (rects.length === 0) {
      return out;
    }
    let winLeft = 0;
    let winTop = 0;
    try {
      const winRect = mainWindow.getWindowProperties().windowRect;
      winLeft = winRect?.left ?? 0;
      winTop = winRect?.top ?? 0;
    } catch {}
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (r.width > 0 && r.height > 0) {
        out.push({
          left: Math.round(r.left - winLeft),
          top: Math.round(r.top - winTop),
          width: Math.round(r.width),
          height: Math.round(r.height),
        });
      }
    }
  } catch {}
  return out;
}

function readWindowSize(mainWindow: window.Window): WindowPixelSize {
  let width = 0;
  let height = 0;
  try {
    const rect = mainWindow.getWindowProperties().windowRect;
    width = rect?.width ?? 0;
    height = rect?.height ?? 0;
  } catch {}
  if (width <= 0 || height <= 0) {
    const screen = readWindowDisplay(mainWindow);
    if (screen !== undefined) {
      width = screen.width;
      height = screen.height;
    }
  }
  return { width, height };
}

function maximumRefreshRate(mainWindow: window.Window): number | undefined {
  const screen = readWindowDisplay(mainWindow);
  if (screen === undefined) {
    return undefined;
  }
  const rate = (screen.supportedRefreshRates ?? []).reduce(
    (maximum: number, hz: number): number => Math.max(maximum, hz),
    screen.refreshRate,
  );
  return rate > 0 ? rate : undefined;
}

// Maps NSH ModalConfig orientation bitmask (Portrait=1, PortraitUpsideDown=2,
// LandscapeLeft=4, LandscapeRight=8) to HarmonyOS `window.Orientation`.
// HarmonyOS has no arbitrary 2- or 3-orientation subset (e.g. Portrait + LandscapeLeft);
// mixed portrait+landscape subsets degrade to `AUTO_ROTATION_RESTRICTED` (honoring
// the Control Panel rotation lock) while all-4 uses `AUTO_ROTATION_RESTRICTED`.
function resolvePreferredOrientation(mask: number): window.Orientation {
  const PORTRAIT = 1;
  const PORTRAIT_UPSIDE_DOWN = 2;
  const LANDSCAPE_LEFT = 4;
  const LANDSCAPE_RIGHT = 8;
  switch (mask & 0x0f) {
    case PORTRAIT:
      return window.Orientation.PORTRAIT;
    case PORTRAIT_UPSIDE_DOWN:
      return window.Orientation.PORTRAIT_INVERTED;
    case LANDSCAPE_LEFT:
      return window.Orientation.LANDSCAPE;
    case LANDSCAPE_RIGHT:
      return window.Orientation.LANDSCAPE_INVERTED;
    case PORTRAIT | PORTRAIT_UPSIDE_DOWN:
      return window.Orientation.AUTO_ROTATION_PORTRAIT_RESTRICTED;
    case LANDSCAPE_LEFT | LANDSCAPE_RIGHT:
      return window.Orientation.AUTO_ROTATION_LANDSCAPE_RESTRICTED;
    default:
      return window.Orientation.AUTO_ROTATION_RESTRICTED;
  }
}
