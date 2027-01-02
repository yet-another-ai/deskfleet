import { common } from "@kit.AbilityKit";
import { deviceInfo } from "@kit.BasicServicesKit";
import { FrameNode, NodeContent } from "@ohos.arkui.node";
import { UIContext } from "@ohos.arkui.UIContext";
import { type WireMenuItem } from "../desktop/DesktopMenuUtils";
import { type NshShareAnchor } from "../providers/PlatformProviderTypes";

export interface EditorSettings {
  belowViewport?: boolean;
  targetId: number;
  windowId?: number | null;
  multiline: boolean;
  secure: boolean;
  text: string;
  count: number;
  width: number;
  height: number;
  placeholder: string;
  fontSize: number;
  fontWeight: number;
  fontFamily?: string | null;
  fontFeature?: string | null;
  letterSpacing?: number;
  italic: boolean;
  color: number;
  placeholderColor: number;
  caretColor: number;
  selectionColor: number;
  editable: boolean;
  autoCorrect: boolean;
  reportPaste: boolean;
  listensPaste: boolean;
  pasteMaxSize?: number | null;
  editActions?: boolean;
  selectTextOnFocus: boolean;
  scrollbarVisible: boolean;
  hitTest: number;
  align: number;
  rtl: boolean;
  capitalize: number;
  keyboard: string;
  enterKey: string;
  blurOnSubmit: boolean;
  maxLength?: number | null;
  autoFill: boolean;
  contentType?: string | null;
  autoFocus: boolean;
  accessibility?: EditorAccessibility | null;
}

export interface EditorAccessibility {
  label: string;
  hint: string;
  stateDescription?: string;
  api23?: boolean;
  hidden: boolean;
  accessible?: boolean | null;
  disabled: boolean;
}

export interface EditorCommand {
  targetId: number;
  kind: string;
  start: number;
  end: number;
  x: number;
  y: number;
  width: number;
  height: number;
  animated: boolean;
  text?: string | null;
  actions?: string[] | null;
}

export interface EditorEventPayload {
  readonly kind: string;
  readonly text: string;
  readonly count: number;
  readonly start: number;
  readonly end: number;
  readonly width: number;
  readonly height: number;
  readonly x: number;
  readonly y: number;
  readonly html?: string | null;
  readonly files?: string | null;
  readonly pastedFiles?: string | null;
  readonly image?: string | null;
  readonly imageTooLarge?: number | null;
}

export interface EditorReceipt {
  accepted: boolean;
  count: number;
}

export interface EditorKeyEventPayload {
  action: number;
  keyCode: number;
  keyText: string;
  unicode: number;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  cmd: boolean;
  capsLock?: boolean;
  timestamp: number;
}

export interface EditorPlannedEdit {
  text: string;
  clipped: string;
  caret: number;
  changed: boolean;
}

export interface MenuActionPayload {
  targetId: number;
  action: string;
  kind?: string;
  generation?: number;
}

export interface WebSettings {
  sharedCookies: boolean;
  clearCookies: boolean;
  targetId: number;
  windowId?: number | null;
  url?: string | null;
  html?: string | null;
  htmlBaseUrl?: string | null;
  loadGeneration: number;
  javaScriptEnabled: boolean;
  scrollEnabled: boolean;
  zoomable: boolean;
  userAgent?: string | null;
  injectedJavascript?: string | null;
  documentStartScript: string;
  urlSchemes: string[];
}

export interface WebHeader {
  headerKey: string;
  headerValue: string;
}

export interface WebCommand {
  targetId: number;
  kind: string;
  url?: string | null;
  headers?: WebHeader[] | null;
  script?: string | null;
  x?: number | null;
  y?: number | null;
  requestId?: string | null;
  downloadId?: string | null;
  path?: string | null;
}

export interface WebDownloadPayload {
  state: string;
  id: string;
  filename: string;
  path: string;
  bytes: number;
  mimeType?: string;
  method?: string;
  requestId?: string;
  ok?: boolean;
  errorCode?: string;
}

export interface WebEventPayload {
  targetId: number;
  phase: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  message?: string;
  code?: number;
  download?: WebDownloadPayload;
  x?: number;
  y?: number;
}

export interface SystemReply {
  has?: boolean;
  denied?: boolean;
  text?: string;
  html?: string;
  uri?: string;
  width?: number;
  height?: number;
  tooLarge?: number;
  files?: string;
  pastedFiles?: string;
  permission?: string;
  shown?: boolean;
  opened?: boolean;
  pressed?: string;
  error?: string;
  code?: string;
  phase?: string;
  final?: boolean;
}

export interface SystemRequest {
  op: string;
  paths?: string[];
  text?: string;
  uri?: string;
  name?: string;
  title?: string;
  body?: string;
  silent?: boolean;
  count?: number;
  maxBytes?: number;
  ask?: boolean;
  lang?: string;
  interim?: boolean;
  ephemeral?: boolean;
}

export interface ClipboardReply extends SystemReply {
  has?: boolean;
  denied?: boolean;
  text?: string;
  html?: string;
  uri?: string;
  width?: number;
  height?: number;
  tooLarge?: number;
  files?: string;
  pastedFiles?: string;
}

export interface ExtractedPasteData {
  text: string;
  html?: string;
  files?: string;
  pastedFiles?: string;
  image?: string;
  tooLarge?: number;
}

export interface NotificationReply extends SystemReply {
  permission?: string;
  shown?: boolean;
  pressed?: string;
}

export interface SpeechReply extends SystemReply {
  phase: string;
  text?: string;
  final?: boolean;
  error?: string;
}

export interface CameraReply {
  phase: string;
  file?: PickedDescriptor;
  error?: string;
}

export interface PhotosAccessReply {
  granted: boolean;
  asked: boolean;
  observing?: boolean;
}

export interface PhotosAssetItem {
  id: string;
  width: number;
  height: number;
  orientation: number;
}

export interface PhotosRecentReply {
  assets?: PhotosAssetItem[];
  errorCode?: number;
  errorKind?: string;
  errorMessage?: string;
}

export interface PhotosReadReply {
  bytes?: Uint8Array;
  fd?: number;
  name?: string;
  width?: number;
  height?: number;
  errorCode?: number;
  errorKind?: string;
  errorMessage?: string;
}

export interface PushEventPayload {
  kind: string;
  token?: string;
  id?: string;
  threadId?: string;
  payload?: string;
  error?: string;
}

export interface PushEventReply {
  banner: boolean;
  list: boolean;
  sound: boolean;
  badge: boolean;
  completionId?: number;
}

export interface PickedDescriptor {
  fd: number;
  name: string;
}

export interface WireTrayIcon {
  format: string;
  width?: number;
  height?: number;
  whiteBase64?: string;
  blackBase64?: string;
  dataBase64?: string;
}

export interface TrayCommand {
  title?: string;
  tooltip?: string;
  click?: number;
  icon?: WireTrayIcon;
  items?: WireMenuItem[];
}

export interface NativeTrayHost {
  isClosed: () => boolean;
  isMainParked: () => boolean;
  showMainWindow: () => void;
  onRightMenuWillSelect: () => void;
  runForTrayRemoval: (
    remove: (retryOnBackground: boolean) => Promise<void>,
  ) => Promise<void>;
  emit: (kind: string, payload: string) => void;
}

export interface NshRuntimeContext {
  isActive(): boolean;
  getUIContext(): UIContext;
  getUIContextFor?(componentId: string): UIContext;
  getWindowUIContext?(windowId: number): UIContext | undefined;
  queryWindowDisplayId?(platformWindowId: number): number | undefined;
  requestFocus?(componentId: string): boolean;
  colorMode?(): ThemeColorMode;
  attachNativeNode(targetId: number, content: FrameNode | null): boolean;
  attachNativeSubtree(targetId: number, content: FrameNode | null, slot: NodeContent): boolean;
  retireNativeNode(targetId: number): boolean;
  editorEvent(targetId: number, event: EditorEventPayload): EditorReceipt;
  editorKeyEvent?(targetId: number, event: EditorKeyEventPayload): boolean;
  editorPlanEdit?(
    targetId: number,
    current: string,
    start: number,
    end: number,
    inserted: string,
    normalizePaste: boolean,
  ): EditorPlannedEdit;
  editorPlanReplace?(
    targetId: number,
    previous: string,
    candidate: string,
  ): EditorPlannedEdit;
  viewAction(action: MenuActionPayload): boolean;
  webControllerAttached(targetId: number, nativeTag: string): boolean;
  webNavigate(targetId: number, url: string): boolean;
  webDownloadAllowed(targetId: number, url: string): boolean;
  webMediaAllowed?(targetId: number, kind: string): boolean;
  webEvent(event: WebEventPayload): boolean;
}

export interface EditorsDriver {
  remove(ids: number[], context: NshRuntimeContext): void;
  update(states: EditorSettings[], commands: EditorCommand[], context: NshRuntimeContext): void;
  dispose(context: NshRuntimeContext): void;
}

export interface WebViewsDriver {
  remove(ids: number[], context: NshRuntimeContext): void;
  update(states: WebSettings[], commands: WebCommand[], context: NshRuntimeContext): void;
  dispose(context: NshRuntimeContext): void;
}

export interface ClipboardDriver {
  execute(
    key: number,
    op: string,
    live: () => boolean,
    maxBytes?: number,
  ): Promise<ClipboardReply>;
  openPastedUris(payloadJson: string, live: () => boolean): Promise<ClipboardReply>;
  closePastedFiles(pastedFiles?: string): void;
  cancel(key: number): void;
  close(): void;
}

export interface NotificationsDriver {
  permission(ask: boolean): Promise<NotificationReply>;
  show(name: string, title: string, body: string, silent?: boolean): Promise<NotificationReply>;
  cancel(name: string): Promise<void>;
  badge(count: number): Promise<void>;
  listen(listener?: (reply: NotificationReply) => void): void;
  close(): void;
}

export interface ShareDriver {
  show(
    context: common.UIAbilityContext,
    key: number,
    request: SystemRequest,
    live: () => boolean,
    anchor?: NshShareAnchor,
  ): Promise<SystemReply>;
  cancel(key: number): void;
  close(): void;
}

export interface SpeechDriver {
  start(
    key: number,
    language: string | undefined,
    interim: boolean,
    reply: (event: SpeechReply) => void,
  ): Promise<void>;
  stop(key: number, abort: boolean): Promise<void>;
  close(): void;
}

export interface LocationDriver {
  isAvailable(): boolean;
  wasAsked(): boolean;
  queryStatus(): string | undefined;
  observeEnabledChange(onChange: (enabled: boolean) => void): void;
  observeStatusChange?(onChange: (status?: string) => void): void;
  requestPermission(
    key: number,
    reply: (asked: boolean, prompted: boolean, status?: string) => void,
  ): Promise<void>;
  close(): void;
}

export interface CameraDriver {
  takePhoto(
    key: number,
    savePath: string,
    isClosed: () => boolean,
    reply: (event: CameraReply) => void,
  ): Promise<void>;
  cancel(key: number): void;
  close(): void;
}

export interface PhotosDriver {
  isAvailable(): boolean;
  hasAsked(): boolean;
  observe(): boolean;
  syncPermissionState(): void;
  cancel(requestId: number): void;
  requestAccess(reply: (result: PhotosAccessReply) => void): Promise<void>;
  recent(
    requestId: number,
    limit: number,
    reply: (result: PhotosRecentReply) => void,
  ): Promise<void>;
  thumbnail(
    requestId: number,
    id: string,
    maxDimension: number,
    reply: (result: PhotosReadReply) => void,
  ): Promise<void>;
  load(requestId: number, id: string, reply: (result: PhotosReadReply) => void): Promise<void>;
  close(): void;
}

export interface PushDriver {
  register(): Promise<void>;
  completeBackground(completionId: number, result: string): void;
  close(): void;
}

export interface PickerDriver {
  pickImages(
    limit: number,
    isClosed: () => boolean,
    deliver: (files: PickedDescriptor[]) => void,
  ): void;
  pickFiles(
    context: common.UIAbilityContext,
    limit: number,
    filters: string[] | undefined,
    isClosed: () => boolean,
    deliver: (files: PickedDescriptor[]) => void,
  ): void;
  openFileDialog(
    context: common.UIAbilityContext,
    count?: number,
    mode?: string,
    filters?: string[],
    defaultUri?: string,
  ): Promise<string[]>;
  saveFileDialog(
    context: common.UIAbilityContext,
    name?: string,
    filters?: string[],
    defaultUri?: string,
  ): Promise<string[]>;
}

export interface TrayDriver {
  isAdded(): boolean;
  settled(): Promise<void>;
  enqueueSet(cmd: TrayCommand): void;
  enqueueRemove(): void;
  removeSync(): void;
}

let desktopMenuOpenCount = 0;

export function isDesktopMenuOpen(): boolean {
  return desktopMenuOpenCount > 0;
}

let desktopMenusClosedWaiters: Array<() => void> = [];

export function adjustDesktopMenuOpen(delta: number): void {
  desktopMenuOpenCount = Math.max(0, desktopMenuOpenCount + delta);
  if (desktopMenuOpenCount === 0 && desktopMenusClosedWaiters.length > 0) {
    const waiters = desktopMenusClosedWaiters;
    desktopMenusClosedWaiters = [];
    for (const waiter of waiters) {
      waiter();
    }
  }
}

/**
 * Whether the current HarmonyOS device exposes system folder selection
 * (requires both desktop form factor and the FolderSelection SysCap; API 26
 * phones advertise the SysCap for file mode while still rejecting folder and
 * mixed modes in the FilePicker UI).
 */
export function supportsFolderSelection(): boolean {
  try {
    const deviceType = (deviceInfo.deviceType ?? "").trim().toLowerCase();
    if (deviceType !== "2in1" && deviceType !== "pc" && deviceType !== "desktop") {
      return false;
    }
    return canIUse("SystemCapability.FileManagement.UserFileService.FolderSelection");
  } catch {
    return false;
  }
}

/** Runs `waiter` once no desktop menu is open (immediately if none is). */
export function onDesktopMenusClosed(waiter: () => void): void {
  if (desktopMenuOpenCount === 0) {
    waiter();
  } else {
    desktopMenusClosedWaiters.push(waiter);
  }
}
