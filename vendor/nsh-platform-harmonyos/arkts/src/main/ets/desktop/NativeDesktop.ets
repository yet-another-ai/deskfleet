import { AbilityConstant, ConfigurationConstant, common } from "@kit.AbilityKit";
import { util } from "@kit.ArkTS";
import { ColorMetrics, window } from "@kit.ArkUI";
import { deviceInfo } from "@kit.BasicServicesKit";
import { image } from "@kit.ImageKit";
import { BuilderNode, ComponentContent, FrameNode, NodeContent } from "@ohos.arkui.node";
import { UIContext } from "@ohos.arkui.UIContext";
import display from "@ohos.display";
import pointer from "@ohos.multimodalInput.pointer";
import { NativeMenuCleanup } from "../core/NativeMenus";
import { createTray, syncEditorImeCursor } from "../core/NshFeatures";
import {
  estimateDesktopMenuWidth,
  fnv1a64Hex,
  splitMenuGroups,
  type WireMenuItem,
} from "./DesktopMenuUtils";
import {
  adjustDesktopMenuOpen,
  type NativeTrayHost,
  type TrayCommand,
  type TrayDriver,
  type WireTrayIcon,
} from "../core/NshRuntimeTypes";
import {
  NSH_SUBWINDOW_BRIDGE_KEY,
  NSH_SUBWINDOW_ROUTE,
  SubWindowPageBridge,
} from "./NshSubWindowPage";

interface WireSize {
  width: number;
  height: number;
}

interface WireCommand extends TrayCommand {
  op: string;
  windowId?: number;
  kind?: string;
  modal?: boolean;
  parentWindowId?: number;
  position?: string;
  title?: string;
  titleBarStyle?: string;
  titleBarHeight?: number;
  frame?: string;
  minSize?: WireSize | null;
  maxSize?: WireSize | null;
  aspectRatio?: number | null;
  resizable?: boolean;
  movable?: boolean;
  minimizable?: boolean;
  maximizable?: boolean;
  closable?: boolean;
  focusable?: boolean;
  activate?: boolean;
  closeOnPress?: boolean;
  closeOnBlur?: boolean;
  level?: string;
  pointerEvents?: string;
  transparent?: boolean;
  backdrop?: string;
  shadow?: boolean;
  capture?: boolean;
  action?: string;
  mode?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  contentSized?: boolean;
  titleBarHidden?: boolean;
  visible?: boolean;
  display?: string;
  critical?: boolean;
  generation?: number;
  targetId?: number;
  openIndex?: number;
  items?: WireMenuItem[];
  tooltip?: string;
  click?: number;
  icon?: WireTrayIcon;
  id?: number;
  hasOpenSubWindows?: boolean;
  touchable?: boolean;
  rects?: WireBoundsPayload[];
  enabled?: boolean;
  token?: number;
  allow?: boolean;
}

interface AspectRatioWindow {
  setContentAspectRatio?: (
    ratio: number,
    isPersistent?: boolean,
    needUpdateRect?: boolean,
  ) => Promise<void>;
  setAspectRatio?: (ratio: number) => Promise<void>;
  resetAspectRatio?: () => Promise<void>;
}

interface TouchableAreasWindow {
  setTouchableAreas?: (rects: Array<window.Rect>) => Promise<void>;
}

function applyMainAspectRatio(win: window.Window, ratio: number | null): void {
  const target = win as AspectRatioWindow;
  if (ratio === null) {
    if (typeof target.resetAspectRatio === "function") {
      try {
        target.resetAspectRatio().catch((): void => {});
      } catch {}
    }
    return;
  }
  if (!Number.isFinite(ratio) || ratio <= 0) {
    return;
  }
  if (deviceInfo.sdkApiVersion >= 21 && typeof target.setContentAspectRatio === "function") {
    try {
      target.setContentAspectRatio(ratio, false, true).catch((): void => {});
      return;
    } catch {}
  }
  if (typeof target.setAspectRatio === "function") {
    try {
      target.setAspectRatio(ratio).catch((): void => {});
    } catch {}
  }
}

async function applyWindowTouchableAreas(
  win: window.Window,
  touchable: boolean,
  rects: WireBoundsPayload[],
  ui: UIContext,
): Promise<void> {
  try {
    await win.setWindowTouchable(touchable);
  } catch {}
  if (!touchable || rects.length === 0 || deviceInfo.sdkApiVersion < 26) {
    return;
  }
  const target = win as TouchableAreasWindow;
  if (typeof target.setTouchableAreas !== "function") {
    return;
  }
  try {
    const props = win.getWindowProperties();
    const scale = resolveScaleFactor(props.displayId, resolveLiveWindowUiContext(win, ui));
    const maxW = Math.max(1, props.windowRect.width);
    const maxH = Math.max(1, props.windowRect.height);
    const nativeRects: window.Rect[] = [];
    const limit = Math.min(rects.length, 10);
    for (let i = 0; i < limit; i++) {
      const r = rects[i];
      const left = Math.max(0, Math.min(maxW, Math.round(r.x * scale)));
      const top = Math.max(0, Math.min(maxH, Math.round(r.y * scale)));
      const right = Math.max(left, Math.min(maxW, Math.round((r.x + r.width) * scale)));
      const bottom = Math.max(top, Math.min(maxH, Math.round((r.y + r.height) * scale)));
      if (right > left && bottom > top) {
        nativeRects.push({
          left,
          top,
          width: right - left,
          height: bottom - top,
        });
      }
    }
    if (nativeRects.length > 0) {
      await target.setTouchableAreas(nativeRects);
    }
  } catch {
    // `setTouchableAreas` requires `ohos.permission.SET_WINDOW_TOUCH_AREAS`;
    // degrade gracefully to whole-window touchability when unavailable.
  }
}

interface WireBoundsPayload {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface WireWindowStatePayload {
  mode: string;
  minimized: boolean;
  visible: boolean;
  focused: boolean;
  bounds: WireBoundsPayload;
  contentBounds: WireBoundsPayload;
  normalBounds: WireBoundsPayload;
  displayName?: string;
  scaleFactor: number;
}

interface WireTitleBarPayload {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface PopupMenuContentParams {
  owner: NativeDesktop;
  generation: number;
  items: WireMenuItem[];
  colorMode: ThemeColorMode;
}

@Observed
class MenuBarState {
  items: WireMenuItem[] = [];
  colorMode: ThemeColorMode = ThemeColorMode.SYSTEM;
  activeIndex: number = -1;
  revision: number = 0;
}

interface MenuBarContentParams {
  owner: NativeDesktop;
  state: MenuBarState;
}

interface MenuBarDropdownLease {
  triggerIndex: number;
  menuContent: ComponentContent<PopupMenuContentParams>;
  opening: Promise<void>;
  retired: boolean;
  disappeared: boolean;
}

interface PopupMenuAnchorParams {
  anchorId: string;
  x: number;
  y: number;
  onReady: (uniqueId: number) => void;
}

interface PopupMenuLease {
  windowId?: number;
  generation: number;
  ui: UIContext;
  anchorContent: ComponentContent<PopupMenuAnchorParams>;
  menuContent?: ComponentContent<PopupMenuContentParams>;
  opening: Promise<void>;
  retired: boolean;
  disappeared: boolean;
  settled: boolean;
}

const KEYCODE_DPAD_LEFT: number = 2014;
const KEYCODE_DPAD_RIGHT: number = 2015;
// Resolve before HarmonyOS's 10-second `onPrepareTerminationAsync` watchdog kills the app.
const SYSTEM_QUIT_TIMEOUT_MS: number = 9000;

interface PendingSystemQuit {
  resolve: (choice: AbilityConstant.PrepareTermination) => void;
  timerId: number;
}

const activeDesktopHosts: NativeDesktop[] = [];

export function onPrepareTerminationAsync(): Promise<AbilityConstant.PrepareTermination> {
  for (let i = activeDesktopHosts.length - 1; i >= 0; i--) {
    const host = activeDesktopHosts[i];
    if (host.isSystemQuitIntercepted()) {
      return host.requestSystemQuit();
    }
  }
  return Promise.resolve(AbilityConstant.PrepareTermination.TERMINATE_IMMEDIATELY);
}

export function onPrepareToTerminateAsync(): Promise<boolean> {
  return onPrepareTerminationAsync().then(
    (choice: AbilityConstant.PrepareTermination): boolean =>
      choice === AbilityConstant.PrepareTermination.CANCEL,
  );
}

export function isDesktopDevice(deviceType: string | undefined): boolean {
  const normalized = (deviceType ?? "").trim();
  return normalized === "2in1" || normalized === "pc" || normalized === "desktop";
}

function menuItemKey(item: WireMenuItem, index: number): string {
  return `${index}:${item.kind}:${item.id ?? 0}:${item.label ?? ""}`;
}

class SubMenuBuilderModifier implements AttributeModifier<MenuItemAttribute> {
  private readonly builder?: CustomBuilder;

  constructor(builder?: CustomBuilder) {
    this.builder = builder;
  }

  applyNormalAttribute(instance: MenuItemAttribute): void {
    if (this.builder === undefined || deviceInfo.sdkApiVersion < 26) {
      return;
    }
    const raw: ESObject = instance;
    if (typeof raw["subMenuBuilder"] === "function") {
      raw["subMenuBuilder"](this.builder);
    }
  }
}

class DesktopMenuWidthModifier implements AttributeModifier<MenuAttribute> {
  private readonly fixedWidth?: number;

  constructor(fixedWidth?: number) {
    this.fixedWidth = fixedWidth;
  }

  applyNormalAttribute(instance: MenuAttribute): void {
    if (this.fixedWidth !== undefined) {
      instance.width(this.fixedWidth);
    }
  }
}

@Component
struct DesktopSubmenuView {
  owner?: NativeDesktop;
  generation: number = 0;
  items: WireMenuItem[] = [];

  @Builder
  subMenuBuilder(children: WireMenuItem[]) {
    DesktopSubmenuView({
      owner: this.owner,
      generation: this.generation,
      items: children,
    });
  }

  @Builder
  private iconSubmenuRow(item: WireMenuItem, pixelMap: image.PixelMap) {
    Row({ space: 8 }) {
      Image(pixelMap)
        .width(16)
        .height(16)
        .objectFit(ImageFit.Contain);
      Text(item.label ?? "")
        .fontSize($r("sys.float.Body_M"))
        .fontColor($r("sys.color.font_primary"))
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1);
      SymbolGlyph($r("sys.symbol.chevron_right"))
        .fontSize("16vp")
        .fontColor([$r("sys.color.icon_tertiary")])
        .margin({ left: 12 });
    }
    .width("100%")
    .constraintSize({ minHeight: 36 })
    .padding({
      left: $r("sys.float.padding_level6"),
      right: $r("sys.float.padding_level6"),
      top: $r("sys.float.padding_level3"),
      bottom: $r("sys.float.padding_level3"),
    })
    .alignItems(VerticalAlign.Center)
    .opacity(item.enabled === false ? $r("sys.float.interactive_disable") : 1.0);
  }

  @Builder
  private iconActionRow(item: WireMenuItem, pixelMap: image.PixelMap) {
    Row({ space: 8 }) {
      if (item.checked !== undefined) {
        Row() {
          if (item.checked === true) {
            SymbolGlyph($r("sys.symbol.checkmark"))
              .fontSize("16vp")
              .fontColor([$r("sys.color.icon_primary")]);
          }
        }
        .width(16)
        .height(16)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center);
      }
      Image(pixelMap)
        .width(16)
        .height(16)
        .objectFit(ImageFit.Contain);
      Text(item.label ?? "")
        .fontSize($r("sys.float.Body_M"))
        .fontColor(item.destructive ? $r("sys.color.warning") : $r("sys.color.font_primary"))
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1);
      if (item.shortcut !== undefined && item.shortcut.length > 0) {
        Text(item.shortcut)
          .fontSize($r("sys.float.Body_S"))
          .fontColor($r("sys.color.font_secondary"))
          .margin({ left: 12 });
      }
    }
    .width("100%")
    .constraintSize({ minHeight: 36 })
    .padding({
      left: $r("sys.float.padding_level6"),
      right: $r("sys.float.padding_level6"),
      top: $r("sys.float.padding_level3"),
      bottom: $r("sys.float.padding_level3"),
    })
    .alignItems(VerticalAlign.Center)
    .opacity(item.enabled === false ? $r("sys.float.interactive_disable") : 1.0);
  }

  private customMenuWidth(): number | undefined {
    for (let i = 0; i < this.items.length; i++) {
      const item = this.items[i];
      if (item.kind === "separator" || item.icon === undefined) {
        continue;
      }
      if (item.kind === "submenu" && deviceInfo.sdkApiVersion < 26) {
        continue;
      }
      if (this.owner?.resolveMenuItemIcon(item.icon, this.getUIContext()) !== undefined) {
        return estimateDesktopMenuWidth(this.items);
      }
    }
    return undefined;
  }

  build() {
    Menu() {
      ForEach(
        splitMenuGroups(this.items),
        (group: WireMenuItem[], groupIndex: number) => {
          MenuItemGroup() {
            ForEach(
              group,
              (item: WireMenuItem, index: number) => {
                if (item.kind === "submenu") {
                  if (
                    deviceInfo.sdkApiVersion >= 26 &&
                    item.icon !== undefined &&
                    this.owner?.resolveMenuItemIcon(item.icon, this.getUIContext()) !== undefined
                  ) {
                    MenuItem(
                      this.iconSubmenuRow(
                        item,
                        this.owner!.resolveMenuItemIcon(item.icon, this.getUIContext())!,
                      ),
                    )
                      .enabled(item.enabled !== false)
                      .attributeModifier(
                        new SubMenuBuilderModifier(
                          item.enabled !== false && (item.items?.length ?? 0) > 0
                            ? (): void => {
                                this.subMenuBuilder(item.items ?? []);
                              }
                            : undefined,
                        ),
                      );
                  } else {
                    MenuItem({
                      content: item.label ?? "",
                      builder:
                        item.enabled !== false && (item.items?.length ?? 0) > 0
                          ? (): void => {
                              this.subMenuBuilder(item.items ?? []);
                            }
                          : undefined,
                    }).enabled(item.enabled !== false);
                  }
                } else if (
                  item.icon !== undefined &&
                  this.owner?.resolveMenuItemIcon(item.icon, this.getUIContext()) !== undefined
                ) {
                  MenuItem(
                    this.iconActionRow(
                      item,
                      this.owner!.resolveMenuItemIcon(item.icon, this.getUIContext())!,
                    ),
                  )
                    .enabled(item.enabled !== false)
                    .onClick((): void => {
                      if (item.enabled !== false) {
                        this.owner?.selectMenuItem(this.generation, item.id ?? 0, item.role);
                      }
                    });
                } else if (item.destructive) {
                  MenuItem({
                    content: item.label ?? "",
                    labelInfo: item.shortcut,
                  })
                    .selected(item.checked === true)
                    .selectIcon(item.checked !== undefined)
                    .enabled(item.enabled !== false)
                    .contentFontColor($r("sys.color.warning"))
                    .onClick((): void => {
                      this.owner?.selectMenuItem(this.generation, item.id ?? 0, item.role);
                    });
                } else {
                  MenuItem({
                    content: item.label ?? "",
                    labelInfo: item.shortcut,
                  })
                    .selected(item.checked === true)
                    .selectIcon(item.checked !== undefined)
                    .enabled(item.enabled !== false)
                    .onClick((): void => {
                      this.owner?.selectMenuItem(this.generation, item.id ?? 0, item.role);
                    });
                }
              },
              (item: WireMenuItem, index: number): string => menuItemKey(item, index),
            );
          };
        },
        (_group: WireMenuItem[], groupIndex: number): string => `g:${groupIndex}`,
      );
    }
      .attributeModifier(new DesktopMenuWidthModifier(this.customMenuWidth()))
      .onKeyEvent((event: KeyEvent): void => {
      if (this.generation !== 0 || event.type !== KeyType.Down) {
        return;
      }
      if (event.keyCode === KEYCODE_DPAD_LEFT) {
        this.owner?.stepMenuBarDropdown(-1);
      } else if (event.keyCode === KEYCODE_DPAD_RIGHT) {
        this.owner?.stepMenuBarDropdown(1);
      }
    });
  }
}

@Builder
function desktopPopupMenuBuilder(params: PopupMenuContentParams) {
  WithTheme({ colorMode: params.colorMode }) {
    DesktopSubmenuView({
      owner: params.owner,
      generation: params.generation,
      items: params.items,
    });
  };
}

@Component
struct DesktopMenuBarTrigger {
  owner?: NativeDesktop;
  @ObjectLink state!: MenuBarState;
  item: WireMenuItem = { kind: "action" };
  triggerIndex: number = 0;
  @State hovered: boolean = false;

  private anchorId(): string {
    return `nsh-menubar-item-${this.triggerIndex}`;
  }

  build() {
    Row() {
      Text(this.item.label ?? "")
        .fontSize($r("sys.float.Body_S"))
        .fontColor(
          this.item.enabled === false
            ? $r("sys.color.font_tertiary")
            : $r("sys.color.font_primary"),
        )
        .maxLines(1);
    }
    .id(this.anchorId())
    .height(26)
    .padding({ left: 10, right: 10 })
    .borderRadius(6)
    .alignItems(VerticalAlign.Center)
    .focusable(false)
    .enabled(this.item.enabled !== false)
    .backgroundColor(
      (this.hovered || this.state.activeIndex === this.triggerIndex) && this.item.enabled !== false
        ? $r("sys.color.interactive_hover")
        : Color.Transparent,
    )
    .onHover((isHover: boolean): void => {
      this.hovered = isHover;
      if (isHover && this.item.enabled !== false) {
        this.owner?.hoverMenuBarTrigger(this.triggerIndex, this.item);
      }
    })
    .onClick((): void => {
      this.owner?.clickMenuBarTrigger(this.triggerIndex, this.item);
    });
  }
}

@Component
struct DesktopMenuBarView {
  owner?: NativeDesktop;
  @ObjectLink state!: MenuBarState;

  build() {
    WithTheme({ colorMode: this.state.colorMode }) {
      Column() {
        Scroll() {
          Row({ space: 2 }) {
            ForEach(
              this.state.items,
              (item: WireMenuItem, index: number): void => {
                if (item.kind !== "separator") {
                  DesktopMenuBarTrigger({
                    owner: this.owner,
                    state: this.state,
                    item,
                    triggerIndex: index,
                  });
                }
              },
              (item: WireMenuItem, index: number): string =>
                `${this.state.colorMode}:${menuItemKey(item, index)}:${item.enabled !== false ? 1 : 0}:${item.items?.length ?? 0}`,
            );
          }
          .height(31)
          .padding({ left: 8, right: 8 })
          .alignItems(VerticalAlign.Center);
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .align(Alignment.Start)
        .width("100%")
        .height(31);

        Divider().color($r("sys.color.comp_divider")).strokeWidth("1px");
      }
      .width("100%")
      .height(32)
      .backgroundColor($r("sys.color.background_secondary"));
    };
  }
}

@Builder
function desktopMenuBarBuilder(params: MenuBarContentParams) {
  DesktopMenuBarView({
    owner: params.owner,
    state: params.state,
  });
}

@Component
struct DesktopPopupAnchor {
  anchorId: string = "";
  x: number = 0;
  y: number = 0;
  onReady?: (uniqueId: number) => void;
  private readyFired: boolean = false;

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Column()
        .id(this.anchorId)
        .width(1)
        .height(1)
        .position({ x: this.x, y: this.y })
        .hitTestBehavior(HitTestMode.None)
        .onAreaChange((): void => {
          if (this.readyFired) {
            return;
          }
          const frame = this.getUIContext().getFrameNodeById(this.anchorId);
          if (frame !== null) {
            this.readyFired = true;
            this.onReady?.(frame.getUniqueId());
          }
        });
    }
    .width("100%")
    .height("100%")
    .hitTestBehavior(HitTestMode.None);
  }
}

@Builder
function desktopPopupAnchorBuilder(params: PopupMenuAnchorParams) {
  DesktopPopupAnchor({
    anchorId: params.anchorId,
    x: params.x,
    y: params.y,
    onReady: params.onReady,
  });
}

function resolveSubWindowZLevel(kind?: string, level?: string): number {
  if (level === "aboveDock") {
    return 200;
  }
  if (level === "floating") {
    return 100;
  }
  if (level === "desktopIcon") {
    return -100;
  }
  if (kind === "popup" || kind === "overlay") {
    return 150;
  }
  return 0;
}

// HarmonyOS `Window.setWindowDecorHeight` requires an integer in `[37, 112]` vp.
function clampDecorHeight(height: number): number {
  return Math.max(37, Math.min(112, Math.round(height)));
}

function resolveSystemWindowBackground(
  abilityContext: common.UIAbilityContext,
): string | ColorMetrics | undefined {
  if (deviceInfo.sdkApiVersion >= 18) {
    try {
      return ColorMetrics.resourceColor($r("sys.color.background_primary"));
    } catch {}
  }
  try {
    const argb = abilityContext.resourceManager.getColorSync($r("sys.color.background_primary").id);
    return `#${(argb >>> 0).toString(16).padStart(8, "0").toUpperCase()}`;
  } catch {
    return undefined;
  }
}

function normalizeExplicitDisplayId(rawId?: number): number | undefined {
  return rawId !== undefined && Number.isFinite(rawId) && rawId >= 0 ? Math.trunc(rawId) : undefined;
}
function readWindowExplicitDisplayId(win: window.Window): number | undefined {
  try { return normalizeExplicitDisplayId(win.getWindowProperties().displayId); } catch { return undefined; }
}
function resolveLiveWindowUiContext(win: window.Window, fallbackUi: UIContext): UIContext {
  try { return win.getUIContext() ?? fallbackUi; } catch { return fallbackUi; }
}
function getSystemPrimaryDisplaySync(screens?: display.Display[]): display.Display | undefined {
  let primary: display.Display | undefined = undefined;
  let fallback: display.Display | undefined = undefined;
  try { primary = display.getPrimaryDisplaySync(); } catch {}
  try { fallback = display.getDefaultDisplaySync(); } catch {}
  if (screens === undefined) { return primary ?? fallback; }
  if (primary !== undefined) {
    const pid = primary.id;
    const match = screens.find((s: display.Display): boolean => s.id === pid);
    if (match !== undefined) { return match; }
  }
  if (fallback !== undefined) {
    const fid = fallback.id;
    const match = screens.find((s: display.Display): boolean => s.id === fid);
    if (match !== undefined) { return match; }
  }
  return screens.length > 0 ? screens[0] : undefined;
}
function tryGetExactDisplay(displayId?: number): display.Display | undefined {
  const targetId = normalizeExplicitDisplayId(displayId);
  if (targetId === undefined) { return undefined; }
  try { return display.getDisplayByIdSync(targetId); } catch { return undefined; }
}

interface Point2D { x: number; y: number; }
interface PixelArea { left: number; top: number; width: number; height: number; }
interface MappedGlobalPoint { screen?: display.Display; scale: number; gx: number; gy: number; }
interface ResolvedDisplayLookup { layout: LogicalDisplayLayout | undefined; screen: display.Display | undefined; }
interface InitialSubWindowPlacement { rect: window.Rect; screen: display.Display; }
interface WindowOriginResolution { x: number; y: number; confirmedGlobal: boolean; }
interface LogicalDisplayLayout {
  screen: display.Display;
  id: number;
  isPrimary: boolean;
  pxX: number; pxY: number; pxW: number; pxH: number;
  scale: number;
  lx: number; ly: number; lw: number; lh: number;
}

let cachedLogicalDisplayLayouts: LogicalDisplayLayout[] = [];
let nextTopologyReqId: number = 0;
let publishedTopologyReqId: number = 0;
let inFlightTopologyRefresh: Promise<LogicalDisplayLayout[]> | undefined = undefined;

function findCachedDisplayLayout(displayId?: number): LogicalDisplayLayout | undefined {
  const targetId = normalizeExplicitDisplayId(displayId);
  return targetId !== undefined
    ? cachedLogicalDisplayLayouts.find((d: LogicalDisplayLayout): boolean => d.id === targetId)
    : undefined;
}
function resolveDisplaySync(displayId: number | undefined): ResolvedDisplayLookup {
  const explicitId = normalizeExplicitDisplayId(displayId);
  if (explicitId === undefined) { return { layout: undefined, screen: undefined }; }
  const cached = findCachedDisplayLayout(explicitId);
  return cached !== undefined
    ? { layout: cached, screen: cached.screen }
    : { layout: undefined, screen: tryGetExactDisplay(explicitId) };
}
function resolveWindowScaleFactor(
  exactScreen: display.Display | undefined,
  cachedLayout: LogicalDisplayLayout | undefined,
  fallbackUi: UIContext,
): number {
  if (exactScreen !== undefined && exactScreen.densityPixels > 0) {
    return Math.round(exactScreen.densityPixels * 10000) / 10000;
  }
  if (cachedLayout !== undefined && cachedLayout.scale > 0) { return cachedLayout.scale; }
  try {
    const vp = fallbackUi.vp2px(1);
    if (vp > 0) { return Math.round(vp * 10000) / 10000; }
  } catch {}
  return 1.0;
}
function resolveScaleFactor(displayId: number | undefined, fallbackUi: UIContext): number {
  const resolved = resolveDisplaySync(displayId);
  return resolveWindowScaleFactor(resolved.screen, resolved.layout, fallbackUi);
}
function displayIdHex(idName: string): string { return fnv1a64Hex(idName); }

function refreshLogicalDisplayLayouts(): Promise<LogicalDisplayLayout[]> {
  const reqId = ++nextTopologyReqId;
  let work: Promise<LogicalDisplayLayout[]> | undefined = undefined;
  const run = async (): Promise<LogicalDisplayLayout[]> => {
    let screens: display.Display[] = [];
    try { screens = await display.getAllDisplays(); } catch { return cachedLogicalDisplayLayouts; }
    if (screens.length > 0 && reqId >= publishedTopologyReqId) {
      publishedTopologyReqId = reqId;
      const primary = getSystemPrimaryDisplaySync(screens);
      cachedLogicalDisplayLayouts = computeLogicalDisplayLayouts(screens, primary?.id);
      for (let i = 0; i < activeDesktopHosts.length; i++) {
        activeDesktopHosts[i].onDisplayLayoutsUpdated();
      }
    }
    return cachedLogicalDisplayLayouts;
  };
  work = run().finally((): void => {
    if (inFlightTopologyRefresh === work) { inFlightTopologyRefresh = undefined; }
  });
  inFlightTopologyRefresh = work;
  return work;
}
async function ensureDisplayLayouts(): Promise<LogicalDisplayLayout[]> {
  if (inFlightTopologyRefresh !== undefined) { await inFlightTopologyRefresh; }
  return cachedLogicalDisplayLayouts.length > 0
    ? cachedLogicalDisplayLayouts
    : await refreshLogicalDisplayLayouts();
}
async function resolveTargetDisplay(displayHex?: string, fallbackDisplayId?: number): Promise<display.Display> {
  if (inFlightTopologyRefresh !== undefined) { await inFlightTopologyRefresh; }
  if (displayHex !== undefined && displayHex.length > 0) {
    const wanted = displayHex.toLowerCase();
    const layouts = await refreshLogicalDisplayLayouts();
    const matched = layouts.find(
      (d: LogicalDisplayLayout): boolean => displayIdHex(`display-${d.id}`) === wanted,
    );
    if (matched !== undefined) { return matched.screen; }
    throw new Error(`target display ${displayHex} is unavailable`);
  }
  const targetId = normalizeExplicitDisplayId(fallbackDisplayId);
  if (targetId !== undefined) {
    const screen = findCachedDisplayLayout(targetId)?.screen ?? tryGetExactDisplay(targetId);
    if (screen !== undefined) { return screen; }
  }
  if (cachedLogicalDisplayLayouts.length > 0) {
    const primary = cachedLogicalDisplayLayouts.find((d: LogicalDisplayLayout): boolean => d.isPrimary);
    return (primary ?? cachedLogicalDisplayLayouts[0]).screen;
  }
  const primary = getSystemPrimaryDisplaySync();
  if (primary !== undefined) { return primary; }
  const refreshed = await refreshLogicalDisplayLayouts();
  if (refreshed.length > 0) { return refreshed[0].screen; }
  throw new Error("no display available");
}
async function displayAvailableRectPx(screen: display.Display): Promise<PixelArea> {
  const originX = screen.x ?? 0;
  const originY = screen.y ?? 0;
  try {
    const area = await screen.getAvailableArea();
    if (area.width > 0 && area.height > 0) {
      return { left: originX + area.left, top: originY + area.top, width: area.width, height: area.height };
    }
  } catch {}
  return { left: originX, top: originY, width: screen.width, height: screen.height };
}
function clampPointInArea(left: number, top: number, w: number, h: number, area: PixelArea): Point2D {
  if (area.width <= 0 || area.height <= 0) { return { x: left, y: top }; }
  return {
    x: Math.max(area.left, Math.min(area.left + Math.max(0, area.width - w), left)),
    y: Math.max(area.top, Math.min(area.top + Math.max(0, area.height - h), top)),
  };
}
function centerPointInArea(w: number, h: number, area: PixelArea): Point2D {
  return clampPointInArea(
    area.left + Math.round((area.width - w) / 2),
    area.top + Math.round((area.height - h) / 2),
    w, h, area,
  );
}

const DISPLAY_OVERLAP_EPS: number = 1e-3;
const DISPLAY_BOUNDARY_EPS_PT: number = 1e-2;
interface CandidateLayoutScore { violations: number; distSq: number; cy: number; cx: number; }

function sanitizeDisplayScale(density: number | undefined): number {
  return density !== undefined && Number.isFinite(density) && density > 0
    ? Math.round(density * 10000) / 10000
    : 1.0;
}
function rectEdgeDistanceSq(
  ax: number, ay: number, aw: number, ah: number,
  bx: number, by: number, bw: number, bh: number,
): number {
  const dx = ax >= bx + bw ? ax - (bx + bw) : ax + aw <= bx ? bx - (ax + aw) : 0;
  const dy = ay >= by + bh ? ay - (by + bh) : ay + ah <= by ? by - (ay + ah) : 0;
  return dx * dx + dy * dy;
}
function pointToRectDistanceSq(
  px: number, py: number, rx: number, ry: number, rw: number, rh: number,
): number {
  const dx = px < rx ? rx - px : px > rx + rw ? px - (rx + rw) : 0;
  const dy = py < ry ? ry - py : py > ry + rh ? py - (ry + rh) : 0;
  return dx * dx + dy * dy;
}
function rectsOverlap(
  ax: number, ay: number, aw: number, ah: number,
  bx: number, by: number, bw: number, bh: number,
): boolean {
  return (
    aw > DISPLAY_OVERLAP_EPS && ah > DISPLAY_OVERLAP_EPS &&
    bw > DISPLAY_OVERLAP_EPS && bh > DISPLAY_OVERLAP_EPS &&
    ax + aw > bx + DISPLAY_OVERLAP_EPS && ax < bx + bw - DISPLAY_OVERLAP_EPS &&
    ay + ah > by + DISPLAY_OVERLAP_EPS && ay < by + bh - DISPLAY_OVERLAP_EPS
  );
}
function nearestLayout(
  layouts: LogicalDisplayLayout[],
  distFn: (d: LogicalDisplayLayout) => number,
): LogicalDisplayLayout | undefined {
  if (layouts.length === 0) { return undefined; }
  let best = layouts[0];
  let bestDist = distFn(best);
  for (let i = 1; i < layouts.length; i++) {
    const d = layouts[i];
    const dist = distFn(d);
    if (dist < bestDist || (dist === bestDist && d.id < best.id)) {
      bestDist = dist;
      best = d;
    }
  }
  return best;
}

function computeLogicalDisplayLayouts(
  screens: display.Display[],
  primaryId?: number,
): LogicalDisplayLayout[] {
  if (screens.length === 0) { return []; }
  const resolvedPrimaryId = primaryId ?? getSystemPrimaryDisplaySync(screens)?.id;
  let primaryIdx = screens.findIndex((s: display.Display): boolean => s.id === resolvedPrimaryId);
  if (primaryIdx < 0) { primaryIdx = 0; }
  const primary = screens[primaryIdx];
  const primaryScale = sanitizeDisplayScale(primary.densityPixels);
  const pX = primary.x ?? 0;
  const pY = primary.y ?? 0;
  const pW = Math.max(0, primary.width);
  const pH = Math.max(0, primary.height);

  const placed: LogicalDisplayLayout[] = [{
    screen: primary, id: primary.id, isPrimary: true,
    pxX: pX, pxY: pY, pxW: pW, pxH: pH, scale: primaryScale,
    lx: pX / primaryScale, ly: pY / primaryScale, lw: pW / primaryScale, lh: pH / primaryScale,
  }];
  const remaining = screens.filter((_s: display.Display, idx: number): boolean => idx !== primaryIdx);

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestKey: [number, number, number, number, number] = [
      Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY,
    ];
    for (let i = 0; i < remaining.length; i++) {
      const d = remaining[i];
      const dx = d.x ?? 0;
      const dy = d.y ?? 0;
      const dw = Math.max(0, d.width);
      const dh = Math.max(0, d.height);
      let minEdge = Number.POSITIVE_INFINITY;
      for (let j = 0; j < placed.length; j++) {
        const p = placed[j];
        minEdge = Math.min(minEdge, rectEdgeDistanceSq(dx, dy, dw, dh, p.pxX, p.pxY, p.pxW, p.pxH));
      }
      const key: [number, number, number, number, number] = [
        minEdge, Math.abs(dx - pX) + Math.abs(dy - pY), dy, dx, d.id,
      ];
      for (let k = 0; k < 5; k++) {
        if (key[k] !== bestKey[k]) {
          if (key[k] < bestKey[k]) { bestIdx = i; bestKey = key; }
          break;
        }
      }
    }
    const item = remaining.splice(bestIdx, 1)[0];
    const scaleI = sanitizeDisplayScale(item.densityPixels);
    const pxXI = item.x ?? 0;
    const pxYI = item.y ?? 0;
    const pxWI = Math.max(0, item.width);
    const pxHI = Math.max(0, item.height);
    const lwI = pxWI / scaleI;
    const lhI = pxHI / scaleI;
    const anchor =
      nearestLayout(placed, (p: LogicalDisplayLayout): number =>
        rectEdgeDistanceSq(pxXI, pxYI, pxWI, pxHI, p.pxX, p.pxY, p.pxW, p.pxH),
      ) ?? placed[0];

    let lxI =
      pxXI >= anchor.pxX + anchor.pxW
        ? anchor.lx + anchor.lw + (pxXI - (anchor.pxX + anchor.pxW)) / primaryScale
        : pxXI + pxWI <= anchor.pxX
          ? anchor.lx - lwI - (anchor.pxX - (pxXI + pxWI)) / primaryScale
          : anchor.lx + (pxXI - anchor.pxX) / anchor.scale;
    let lyI =
      pxYI >= anchor.pxY + anchor.pxH
        ? anchor.ly + anchor.lh + (pxYI - (anchor.pxY + anchor.pxH)) / primaryScale
        : pxYI + pxHI <= anchor.pxY
          ? anchor.ly - lhI - (anchor.pxY - (pxYI + pxHI)) / primaryScale
          : anchor.ly + (pxYI - anchor.pxY) / anchor.scale;

    let bestXId: number | undefined = undefined;
    let bestYId: number | undefined = undefined;
    for (let j = 0; j < placed.length; j++) {
      const c = placed[j];
      if (pxYI < c.pxY + c.pxH && pxYI + pxHI > c.pxY) {
        const cx =
          Math.abs(pxXI - (c.pxX + c.pxW)) <= 1.0 ? c.lx + c.lw
            : Math.abs(pxXI + pxWI - c.pxX) <= 1.0 ? c.lx - lwI : undefined;
        if (cx !== undefined && (bestXId === undefined || c.id < bestXId)) { bestXId = c.id; lxI = cx; }
      }
      if (pxXI < c.pxX + c.pxW && pxXI + pxWI > c.pxX) {
        const cy =
          Math.abs(pxYI - (c.pxY + c.pxH)) <= 1.0 ? c.ly + c.lh
            : Math.abs(pxYI + pxHI - c.pxY) <= 1.0 ? c.ly - lhI : undefined;
        if (cy !== undefined && (bestYId === undefined || c.id < bestYId)) { bestYId = c.id; lyI = cy; }
      }
    }

    const overlapsAny = (cx: number, cy: number): boolean =>
      placed.some((o: LogicalDisplayLayout): boolean => rectsOverlap(cx, cy, lwI, lhI, o.lx, o.ly, o.lw, o.lh));
    if (overlapsAny(lxI, lyI)) {
      const baseLx = lxI;
      const baseLy = lyI;
      const xCands: number[] = [baseLx];
      const yCands: number[] = [baseLy];
      for (let j = 0; j < placed.length; j++) {
        xCands.push(placed[j].lx + placed[j].lw, placed[j].lx - lwI);
        yCands.push(placed[j].ly + placed[j].lh, placed[j].ly - lhI);
      }
      let best: CandidateLayoutScore | undefined = undefined;
      for (let xi = 0; xi < xCands.length; xi++) {
        for (let yi = 0; yi < yCands.length; yi++) {
          const cx = xCands[xi];
          const cy = yCands[yi];
          if (overlapsAny(cx, cy)) { continue; }
          let violations = 0;
          for (let j = 0; j < placed.length; j++) {
            const p = placed[j];
            if (
              (pxXI >= p.pxX + p.pxW && cx < p.lx + p.lw - DISPLAY_OVERLAP_EPS) ||
              (pxXI + pxWI <= p.pxX && cx + lwI > p.lx + DISPLAY_OVERLAP_EPS) ||
              (pxYI >= p.pxY + p.pxH && cy < p.ly + p.lh - DISPLAY_OVERLAP_EPS) ||
              (pxYI + pxHI <= p.pxY && cy + lhI > p.ly + DISPLAY_OVERLAP_EPS)
            ) { violations += 1; }
          }
          const distSq = (cx - baseLx) * (cx - baseLx) + (cy - baseLy) * (cy - baseLy);
          if (
            best === undefined || violations < best.violations ||
            (violations === best.violations && (distSq < best.distSq ||
              (distSq === best.distSq && (cy < best.cy || (cy === best.cy && cx < best.cx)))))
          ) { best = { violations, distSq, cy, cx }; }
        }
      }
      if (best !== undefined) { lxI = best.cx; lyI = best.cy; }
    }
    placed.push({
      screen: item, id: item.id, isPrimary: false,
      pxX: pxXI, pxY: pxYI, pxW: pxWI, pxH: pxHI, scale: scaleI,
      lx: lxI, ly: lyI, lw: lwI, lh: lhI,
    });
  }

  const ordered: LogicalDisplayLayout[] = [];
  for (let i = 0; i < screens.length; i++) {
    const found = placed.find((p: LogicalDisplayLayout): boolean => p.id === screens[i].id);
    if (found !== undefined) { ordered.push(found); }
  }
  return ordered;
}

function globalPxToLogicalFromLayouts(
  layouts: LogicalDisplayLayout[],
  gx: number, gy: number, displayId: number | undefined, fallbackUi: UIContext,
): Point2D {
  const chosen =
    (displayId !== undefined ? layouts.find((d: LogicalDisplayLayout): boolean => d.id === displayId) : undefined) ??
    layouts.find((d: LogicalDisplayLayout): boolean => gx >= d.pxX && gx < d.pxX + d.pxW && gy >= d.pxY && gy < d.pxY + d.pxH) ??
    nearestLayout(layouts, (d: LogicalDisplayLayout): number => pointToRectDistanceSq(gx, gy, d.pxX, d.pxY, d.pxW, d.pxH));
  if (chosen !== undefined) {
    return { x: chosen.lx + (gx - chosen.pxX) / chosen.scale, y: chosen.ly + (gy - chosen.pxY) / chosen.scale };
  }
  const scale = resolveScaleFactor(displayId, fallbackUi);
  return { x: gx / scale, y: gy / scale };
}

function globalPxToLogicalSync(gx: number, gy: number, displayId: number | undefined, fallbackUi: UIContext): Point2D {
  const layouts = cachedLogicalDisplayLayouts;
  const hasDisplay =
    displayId === undefined ? layouts.length > 0 : layouts.some((d: LogicalDisplayLayout): boolean => d.id === displayId);
  if ((layouts.length === 0 || !hasDisplay) && inFlightTopologyRefresh === undefined) {
    void refreshLogicalDisplayLayouts();
  }
  return globalPxToLogicalFromLayouts(layouts, gx, gy, displayId, fallbackUi);
}

function logicalToGlobalPxFromLayouts(
  layouts: LogicalDisplayLayout[],
  lx: number, ly: number,
  targetDisplayHex: string | undefined, fallbackDisplayId: number | undefined, fallbackUi: UIContext,
): MappedGlobalPoint {
  const inXH = (d: LogicalDisplayLayout): boolean => lx >= d.lx - DISPLAY_BOUNDARY_EPS_PT && lx < d.lx + d.lw - DISPLAY_BOUNDARY_EPS_PT;
  const inYH = (d: LogicalDisplayLayout): boolean => ly >= d.ly - DISPLAY_BOUNDARY_EPS_PT && ly < d.ly + d.lh - DISPLAY_BOUNDARY_EPS_PT;
  const inXC = (d: LogicalDisplayLayout): boolean => lx >= d.lx - DISPLAY_BOUNDARY_EPS_PT && lx <= d.lx + d.lw;
  const inYC = (d: LogicalDisplayLayout): boolean => ly >= d.ly - DISPLAY_BOUNDARY_EPS_PT && ly <= d.ly + d.lh;

  let chosen: LogicalDisplayLayout | undefined = undefined;
  if (targetDisplayHex && targetDisplayHex.length > 0) {
    const wanted = targetDisplayHex.toLowerCase();
    chosen = layouts.find((d: LogicalDisplayLayout): boolean => displayIdHex(`display-${d.id}`) === wanted);
    if (chosen === undefined) { throw new Error(`target display ${targetDisplayHex} is unavailable`); }
  }
  chosen =
    chosen ??
    layouts.find((d: LogicalDisplayLayout): boolean => inXH(d) && inYH(d)) ??
    layouts.find((d: LogicalDisplayLayout): boolean => (inXH(d) && inYC(d)) || (inXC(d) && inYH(d))) ??
    (fallbackDisplayId !== undefined
      ? layouts.find((d: LogicalDisplayLayout): boolean => d.id === fallbackDisplayId && inXC(d) && inYC(d))
      : undefined) ??
    layouts.find((d: LogicalDisplayLayout): boolean => inXC(d) && inYC(d)) ??
    nearestLayout(layouts, (d: LogicalDisplayLayout): number => pointToRectDistanceSq(lx, ly, d.lx, d.ly, d.lw, d.lh));
  if (chosen !== undefined) {
    const localLx = Math.abs(lx - chosen.lx) <= DISPLAY_BOUNDARY_EPS_PT ? 0 : lx - chosen.lx;
    const localLy = Math.abs(ly - chosen.ly) <= DISPLAY_BOUNDARY_EPS_PT ? 0 : ly - chosen.ly;
    return { screen: chosen.screen, scale: chosen.scale, gx: chosen.pxX + localLx * chosen.scale, gy: chosen.pxY + localLy * chosen.scale };
  }
  const fallbackScreen = tryGetExactDisplay(fallbackDisplayId) ?? getSystemPrimaryDisplaySync();
  const scale = resolveScaleFactor(fallbackScreen?.id ?? fallbackDisplayId, fallbackUi);
  return { screen: fallbackScreen, scale, gx: lx * scale, gy: ly * scale };
}

function resolveWindowOriginPx(
  win: window.Window, props: window.WindowProperties, screen?: display.Display, cachedLayout?: LogicalDisplayLayout,
): WindowOriginResolution {
  const g = props.globalDisplayRect;
  if (g !== undefined && Number.isFinite(g.left) && Number.isFinite(g.top) && (g.width > 0 || g.height > 0)) {
    return { x: g.left, y: g.top, confirmedGlobal: true };
  }
  if (deviceInfo.sdkApiVersion >= 20) {
    try {
      const pos = win.clientToGlobalDisplay(0, 0);
      if (Number.isFinite(pos.x) && Number.isFinite(pos.y)) { return { x: pos.x, y: pos.y, confirmedGlobal: true }; }
    } catch {}
  }
  return {
    x: (screen?.x ?? cachedLayout?.pxX ?? 0) + props.windowRect.left,
    y: (screen?.y ?? cachedLayout?.pxY ?? 0) + props.windowRect.top,
    confirmedGlobal: false,
  };
}

async function resolveDisplayForGlobalPointPx(gx: number, gy: number, fallbackDisplayId?: number): Promise<display.Display | undefined> {
  const layouts = await ensureDisplayLayouts();
  const chosen =
    layouts.find((l: LogicalDisplayLayout): boolean => gx >= l.pxX && gx < l.pxX + l.pxW && gy >= l.pxY && gy < l.pxY + l.pxH) ??
    nearestLayout(layouts, (l: LogicalDisplayLayout): number => pointToRectDistanceSq(gx, gy, l.pxX, l.pxY, l.pxW, l.pxH));
  return chosen?.screen ?? tryGetExactDisplay(fallbackDisplayId) ?? getSystemPrimaryDisplaySync();
}

async function moveWindowToGlobalPx(
  win: window.Window, globalX: number, globalY: number, targetScreen?: display.Display,
): Promise<void> {
  const gx = Math.round(globalX);
  const gy = Math.round(globalY);
  const currentDisplayId = readWindowExplicitDisplayId(win);
  const screen = targetScreen ?? (await resolveDisplayForGlobalPointPx(gx, gy, currentDisplayId));
  const sameDisplay =
    (screen === undefined && currentDisplayId === undefined) ||
    (screen !== undefined && currentDisplayId !== undefined && screen.id === currentDisplayId);
  let lastErr: Error | undefined = undefined;
  if (deviceInfo.sdkApiVersion >= 15 && screen !== undefined) {
    try {
      await win.moveWindowToGlobal(gx - (screen.x ?? 0), gy - (screen.y ?? 0), { displayId: screen.id });
      const afterId = readWindowExplicitDisplayId(win);
      if (sameDisplay || afterId === undefined || afterId === screen.id) { return; }
      lastErr = new Error(`cross-display window move did not reach display ${screen.id}`);
    } catch (err) { lastErr = err instanceof Error ? err : new Error(String(err)); }
  }
  if (deviceInfo.sdkApiVersion >= 20) {
    try {
      await win.moveWindowToGlobalDisplay(gx, gy);
      const afterId = readWindowExplicitDisplayId(win);
      if (sameDisplay || afterId === undefined || (screen !== undefined && afterId === screen.id)) { return; }
      lastErr = new Error(`cross-display window move did not reach display ${screen?.id ?? -1}`);
    } catch (err) { lastErr = err instanceof Error ? err : new Error(String(err)); }
  }
  if (!sameDisplay) { throw lastErr ?? new Error("cross-display window move is unsupported or failed"); }
  try {
    await win.moveWindowTo(gx - (screen?.x ?? 0), gy - (screen?.y ?? 0));
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err));
  }
}

interface WindowLogicalBounds {
  bounds: WireBoundsPayload;
  contentBounds: WireBoundsPayload;
  displayName?: string;
  scale: number;
}

function readWindowLogicalBounds(win: window.Window, fallbackUi: UIContext): WindowLogicalBounds {
  const props = win.getWindowProperties();
  const rect = props.windowRect;
  const drawable = props.drawableRect;
  const winUi = resolveLiveWindowUiContext(win, fallbackUi);
  const explicitDisplayId = normalizeExplicitDisplayId(props.displayId);
  const lookup = resolveDisplaySync(explicitDisplayId);
  const scale = resolveWindowScaleFactor(lookup.screen, lookup.layout, winUi);
  const origin = resolveWindowOriginPx(win, props, lookup.screen, lookup.layout);
  const logicalOrigin: Point2D =
    explicitDisplayId !== undefined || origin.confirmedGlobal
      ? globalPxToLogicalSync(origin.x, origin.y, explicitDisplayId, winUi)
      : { x: origin.x / scale, y: origin.y / scale };
  return {
    bounds: { x: logicalOrigin.x, y: logicalOrigin.y, width: rect.width / scale, height: rect.height / scale },
    contentBounds: {
      x: logicalOrigin.x + drawable.left / scale,
      y: logicalOrigin.y + drawable.top / scale,
      width: (drawable.width > 0 ? drawable.width : rect.width) / scale,
      height: (drawable.height > 0 ? drawable.height : rect.height) / scale,
    },
    displayName: explicitDisplayId !== undefined ? `display-${explicitDisplayId}` : undefined,
    scale,
  };
}

function resolveParentWindowOrigin(
  parentWin: window.Window,
  parentProps: window.WindowProperties,
  targetScreen: display.Display,
): WindowOriginResolution {
  const parentDisplayId = normalizeExplicitDisplayId(parentProps.displayId);
  const lookup = resolveDisplaySync(parentDisplayId);
  const parentScreen =
    parentDisplayId !== undefined
      ? targetScreen.id === parentDisplayId
        ? targetScreen
        : lookup.screen
      : getSystemPrimaryDisplaySync();
  return resolveWindowOriginPx(parentWin, parentProps, parentScreen, lookup.layout);
}

interface WindowChromeState {
  frameNone: boolean;
  titleBarHidden: boolean;
  requestedTitleBarHeight?: number;
  maximizable: boolean;
  minimizable: boolean;
  closable: boolean;
  transparent: boolean;
  backdrop: string;
  backgroundOverridden: boolean;
}

interface WindowStatusResult {
  mode: string;
  minimized: boolean;
}

function windowStatusToState(status: window.WindowStatusType, currentMode: string): WindowStatusResult {
  if (status === window.WindowStatusType.FULL_SCREEN) {
    return { mode: "fullScreen", minimized: false };
  }
  if (status === window.WindowStatusType.MAXIMIZE) {
    return { mode: "maximized", minimized: false };
  }
  if (status === window.WindowStatusType.MINIMIZE) {
    return { mode: currentMode, minimized: true };
  }
  return { mode: "normal", minimized: false };
}

function buildWindowLimits(
  cmd: WireCommand,
  scale: number,
  defaults?: window.WindowLimits,
): window.WindowLimits | undefined {
  const limits: window.WindowLimits = {};
  let hasLimits = false;
  if (cmd.minSize !== undefined) {
    if (cmd.minSize !== null) {
      limits.minWidth = Math.max(1, Math.round(cmd.minSize.width * scale));
      limits.minHeight = Math.max(1, Math.round(cmd.minSize.height * scale));
      hasLimits = true;
    } else if (defaults !== undefined) {
      limits.minWidth = defaults.minWidth;
      limits.minHeight = defaults.minHeight;
      hasLimits = true;
    }
  }
  if (cmd.maxSize !== undefined) {
    if (cmd.maxSize !== null) {
      limits.maxWidth = Math.max(1, Math.round(cmd.maxSize.width * scale));
      limits.maxHeight = Math.max(1, Math.round(cmd.maxSize.height * scale));
      hasLimits = true;
    } else if (defaults !== undefined) {
      limits.maxWidth = defaults.maxWidth;
      limits.maxHeight = defaults.maxHeight;
      hasLimits = true;
    }
  }
  return hasLimits ? limits : undefined;
}

async function setWindowModeHelper(win: window.Window, mode: string): Promise<void> {
  if (mode === "maximized") {
    await win.maximize(window.MaximizePresentation.EXIT_IMMERSIVE);
  } else if (mode === "fullScreen") {
    await win.maximize(window.MaximizePresentation.ENTER_IMMERSIVE);
  } else {
    await win.recover();
  }
}

async function applyWindowBoundsHelper(
  win: window.Window, fallbackUi: UIContext, mode: string,
  x?: number, y?: number, width?: number, height?: number, displayHex?: string,
): Promise<boolean> {
  const explicitScreen = displayHex ? await resolveTargetDisplay(displayHex) : undefined;
  const layouts = await ensureDisplayLayouts();
  if (mode !== "normal") {
    try { await win.recover(); } catch {}
  }
  const winUi = resolveLiveWindowUiContext(win, fallbackUi);
  const props = win.getWindowProperties();
  const rect = props.windowRect;
  const curDisplayId = normalizeExplicitDisplayId(props.displayId);
  const curLookup = resolveDisplaySync(curDisplayId);
  const curScale = resolveWindowScaleFactor(curLookup.screen, curLookup.layout, winUi);
  const curOrigin = resolveWindowOriginPx(win, props, curLookup.screen, curLookup.layout);

  let targetScreen: display.Display | undefined = explicitScreen ?? curLookup.screen;
  let targetScale = explicitScreen !== undefined
    ? resolveWindowScaleFactor(explicitScreen, findCachedDisplayLayout(explicitScreen.id), winUi)
    : curScale;
  let moveX = explicitScreen !== undefined && x === undefined && y === undefined ? (explicitScreen.x ?? 0) : curOrigin.x;
  let moveY = explicitScreen !== undefined && x === undefined && y === undefined ? (explicitScreen.y ?? 0) : curOrigin.y;
  const hasDisplayHex = displayHex !== undefined && displayHex.length > 0;
  if (x !== undefined || y !== undefined) {
    if ((x === undefined || y === undefined) && !hasDisplayHex && curLookup.layout !== undefined) {
      const curLayout = curLookup.layout;
      targetScreen = curLookup.screen;
      targetScale = curLayout.scale;
      moveX = x !== undefined ? Math.round(curLayout.pxX + (x - curLayout.lx) * curLayout.scale) : curOrigin.x;
      moveY = y !== undefined ? Math.round(curLayout.pxY + (y - curLayout.ly) * curLayout.scale) : curOrigin.y;
    } else {
      const curLogical: Point2D = curDisplayId !== undefined || curOrigin.confirmedGlobal
        ? globalPxToLogicalFromLayouts(layouts, curOrigin.x, curOrigin.y, curDisplayId, winUi)
        : { x: curOrigin.x / curScale, y: curOrigin.y / curScale };
      const mapped = logicalToGlobalPxFromLayouts(layouts, x ?? curLogical.x, y ?? curLogical.y, displayHex, curDisplayId, winUi);
      targetScreen = explicitScreen ?? mapped.screen ?? curLookup.screen;
      targetScale = mapped.scale;
      moveX = x === undefined && !hasDisplayHex ? curOrigin.x : Math.round(mapped.gx);
      moveY = y === undefined && !hasDisplayHex ? curOrigin.y : Math.round(mapped.gy);
    }
  }

  const moveRequested = x !== undefined || y !== undefined || hasDisplayHex;
  const crossDisplay = moveRequested && targetScreen !== undefined && (curDisplayId === undefined || targetScreen.id !== curDisplayId);
  const shouldMove = moveRequested && (Math.abs(moveX - curOrigin.x) > 1 || Math.abs(moveY - curOrigin.y) > 1 || crossDisplay);
  if (shouldMove) {
    try { await moveWindowToGlobalPx(win, moveX, moveY, targetScreen); } catch { if (crossDisplay) { return false; } }
    if (crossDisplay && targetScreen !== undefined && readWindowExplicitDisplayId(win) !== targetScreen.id) { return false; }
  }
  const sizeW = width !== undefined ? Math.max(1, Math.round(width * targetScale)) : rect.width;
  const sizeH = height !== undefined ? Math.max(1, Math.round(height * targetScale)) : rect.height;
  if ((width !== undefined || height !== undefined) && (Math.abs(sizeW - rect.width) > 1 || Math.abs(sizeH - rect.height) > 1)) {
    try { await win.resize(sizeW, sizeH); } catch {}
  }
  return shouldMove;
}

function applyTitleBarAndFrameHelper(
  win: window.Window,
  cmd: WireCommand,
  state: WindowChromeState,
  applyOpaqueBackground: () => void,
  emitTitleBar: (payload: WireTitleBarPayload) => void,
): boolean {
  // Track `frameNone` and `titleBarHidden` independently (matching Rust `MainWindowState`)
  // so toggling `frame: none -> default` preserves an explicit `titleBarStyle: hidden`.
  if (cmd.titleBarStyle !== undefined) {
    state.titleBarHidden = cmd.titleBarStyle === "hidden";
  }
  if (cmd.titleBarHeight !== undefined && cmd.titleBarHeight > 0) {
    state.requestedTitleBarHeight = cmd.titleBarHeight;
  }
  if (cmd.frame === "none") {
    state.frameNone = true;
    try {
      win.setWindowDecorVisible(false);
    } catch {}
    try {
      win.setWindowTitleButtonVisible(false, false, false);
    } catch {}
    emitTitleBar({ top: 0, right: 0, bottom: 0, left: 0 });
    return false;
  }
  const restoredFrame = cmd.frame === "default" && state.frameNone;
  if (restoredFrame) {
    state.frameNone = false;
    if (state.backgroundOverridden && !state.transparent && state.backdrop === "none") {
      applyOpaqueBackground();
    }
  }
  if ((cmd.titleBarStyle !== undefined || restoredFrame) && !state.frameNone) {
    try {
      win.setWindowDecorVisible(!state.titleBarHidden);
    } catch {}
    if (restoredFrame) {
      try {
        win.setWindowTitleButtonVisible(state.maximizable, state.minimizable, state.closable);
      } catch {}
    }
    if (state.titleBarHidden) {
      try {
        if (state.requestedTitleBarHeight !== undefined) {
          win.setWindowDecorHeight(clampDecorHeight(state.requestedTitleBarHeight));
        }
      } catch {}
      return true;
    } else {
      emitTitleBar({ top: 0, right: 0, bottom: 0, left: 0 });
    }
  } else if (
    cmd.titleBarHeight !== undefined &&
    cmd.titleBarHeight > 0 &&
    state.titleBarHidden &&
    !state.frameNone
  ) {
    try {
      win.setWindowDecorHeight(clampDecorHeight(cmd.titleBarHeight));
    } catch {}
    return true;
  }
  return false;
}

class SubWindowHost {
  readonly windowId: number;
  private readonly owner: NativeDesktop;
  private win?: window.Window;
  private platformWindowId?: number;
  private ui?: UIContext;
  private pageBridge?: SubWindowPageBridge;
  private queue: Promise<void> = Promise.resolve();
  private destroyed: boolean = false;
  private closingByHost: boolean = false;
  private isModal: boolean = false;
  private frameNone: boolean = false;
  private transparent: boolean = false;
  private backdrop: string = "none";
  private backgroundOverridden: boolean = false;
  private shadowDisabled: boolean = false;
  private titleBarHidden: boolean = false;
  private requestedTitleBarHeight?: number = undefined;
  private maximizable: boolean = true;
  private minimizable: boolean = true;
  private closable: boolean = true;
  private focusable: boolean = true;
  private focusableRestoreTimer?: number = undefined;
  private openedOnce: boolean = false;
  private pendingFocusOnOpen: boolean = false;
  private closeOnBlur: boolean = false;
  private hadFocus: boolean = false;
  private focused: boolean = false;
  private visible: boolean = false;
  private mode: string = "normal";
  private minimized: boolean = false;
  private initialPosition: string = "auto";
  private parentWindowId?: number;
  private userPositioned: boolean = false;
  private hiddenByApp: boolean = false;
  private normalBounds?: WireBoundsPayload;
  private lastStateJson: string = "";
  private lastTitleBarJson: string = "";
  private titleButtonSubscribed: boolean = false;
  private pendingBounds?: WireCommand;
  private flushingBounds: boolean = false;
  private pendingFocusId?: string;
  private defaultLimits?: window.WindowLimits;
  private aspectRatio?: number;
  private adjustingAspect: boolean = false;

  private readonly onRectChange = (data: window.RectChangeOptions): void => {
    if (this.destroyed) {
      return;
    }
    if (
      data.reason === window.RectChangeReason.DRAG_START ||
      data.reason === window.RectChangeReason.DRAG ||
      data.reason === window.RectChangeReason.DRAG_END ||
      data.reason === window.RectChangeReason.MOVE
    ) {
      this.userPositioned = true;
    }
    if (
      this.aspectRatio !== undefined &&
      this.mode === "normal" &&
      !this.adjustingAspect &&
      data.reason === window.RectChangeReason.DRAG_END
    ) {
      this.enqueue(async (): Promise<void> => {
        await this.enforceAspectRatioInternal();
      });
    }
    this.syncState();
    syncEditorImeCursor();
  };

  private readonly onStatusChange = (status: window.WindowStatusType): void => {
    if (this.destroyed) {
      return;
    }
    this.applyWindowStatus(status);
    this.syncState();
    if (this.titleBarHidden && !this.frameNone) {
      this.syncTitleBar();
    }
    syncEditorImeCursor();
    this.owner.notifySubWindowLifecycleChanged();
  };

  private readonly onWindowEvent = (event: window.WindowEventType): void => {
    if (this.destroyed) {
      return;
    }
    let resyncTitleBar = false;
    switch (event) {
      case window.WindowEventType.WINDOW_SHOWN:
        this.visible = true;
        this.hiddenByApp = false;
        resyncTitleBar = true;
        break;
      case window.WindowEventType.WINDOW_ACTIVE:
        this.visible = true;
        this.focused = true;
        this.minimized = false;
        this.hiddenByApp = false;
        this.hadFocus = true;
        this.flushPendingFocus();
        resyncTitleBar = true;
        break;
      case window.WindowEventType.WINDOW_INACTIVE:
        this.focused = false;
        if (this.closeOnBlur && this.hadFocus && this.visible && !this.closingByHost) {
          this.owner.emitEvent("sub-window-blur", JSON.stringify({ windowId: this.windowId }));
        }
        break;
      case window.WindowEventType.WINDOW_HIDDEN:
        this.visible = false;
        this.focused = false;
        break;
      case window.WindowEventType.WINDOW_DESTROYED:
        this.destroyed = true;
        this.owner.onSubWindowRemoved(this.windowId);
        if (!this.closingByHost) {
          this.owner.emitEvent(
            "sub-window-destroyed",
            JSON.stringify({ windowId: this.windowId }),
          );
        }
        this.owner.notifySubWindowLifecycleChanged();
        return;
    }
    this.syncState();
    if (resyncTitleBar && this.titleBarHidden && !this.frameNone) {
      this.syncTitleBar();
    }
    syncEditorImeCursor();
    this.owner.notifySubWindowLifecycleChanged();
  };

  private readonly onTitleButtonRectChange = (rect: window.TitleButtonRect): void => {
    if (!this.destroyed && this.titleBarHidden && !this.frameNone) {
      this.reportTitleBar(rect);
    }
  };

  private readonly onWindowWillClose = (): Promise<boolean> => {
    if (!this.destroyed && !this.closingByHost) {
      if (!this.closable) {
        return Promise.resolve(true);
      }
      this.owner.emitEvent(
        "sub-window-close-press",
        JSON.stringify({ windowId: this.windowId, reason: "closeButton" }),
      );
      // Always defer teardown to Rust so ContentRoot unmounts cleanly before destroyWindow().
      return Promise.resolve(true);
    }
    return Promise.resolve(false);
  };

  constructor(owner: NativeDesktop, windowId: number) {
    this.owner = owner;
    this.windowId = windowId;
  }

  windowRef(): window.Window | undefined {
    return this.destroyed ? undefined : this.win;
  }

  currentPlatformWindowId(): number | undefined {
    if (this.destroyed) { return undefined; }
    if (this.platformWindowId !== undefined && this.platformWindowId > 0) { return this.platformWindowId; }
    try {
      const id = this.win?.getWindowProperties().id;
      if (id !== undefined && Number.isFinite(id) && id > 0) {
        this.platformWindowId = Math.trunc(id);
        return this.platformWindowId;
      }
    } catch {}
    return undefined;
  }

  currentDisplayId(): number | undefined {
    return this.destroyed || !this.win ? undefined : readWindowExplicitDisplayId(this.win);
  }

  uiContext(): UIContext | undefined {
    return this.destroyed ? undefined : this.ui;
  }

  isVisibleNonMinimized(): boolean {
    if (this.destroyed || this.closingByHost || this.hiddenByApp || this.minimized) {
      return false;
    }
    const sub = this.win;
    if (sub === undefined) {
      return false;
    }
    try {
      return (
        sub.isWindowShowing() && sub.getWindowStatus() !== window.WindowStatusType.MINIMIZE
      );
    } catch {
      return this.visible && !this.minimized;
    }
  }

  isFocusedVisible(): boolean {
    if (!this.isVisibleNonMinimized()) {
      return false;
    }
    const sub = this.win;
    if (sub === undefined) {
      return false;
    }
    try {
      return sub.isFocused() || this.focused;
    } catch {
      return this.focused;
    }
  }

  widthVp(): number {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return 0;
    }
    try {
      const props = sub.getWindowProperties();
      const rect = props.drawableRect.width > 0 ? props.drawableRect : props.windowRect;
      const scale = resolveScaleFactor(
        props.displayId,
        resolveLiveWindowUiContext(sub, this.ui ?? this.owner.mainUiContext()),
      );
      return rect.width / scale;
    } catch {
      return 0;
    }
  }

  heightVp(): number {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return 0;
    }
    try {
      const props = sub.getWindowProperties();
      const rect = props.drawableRect.height > 0 ? props.drawableRect : props.windowRect;
      const scale = resolveScaleFactor(
        props.displayId,
        resolveLiveWindowUiContext(sub, this.ui ?? this.owner.mainUiContext()),
      );
      return rect.height / scale;
    } catch {
      return 0;
    }
  }

  updateCursor(style?: pointer.PointerStyle): void {
    const ui = this.ui;
    if (!ui || this.destroyed) {
      return;
    }
    try {
      const controller = ui.getCursorController();
      if (style === undefined) {
        controller.restoreDefault();
      } else {
        controller.setCursor(style);
      }
    } catch {}
  }

  setColorMode(mode: ThemeColorMode): void {
    if (this.destroyed) {
      return;
    }
    this.pageBridge?.setColorMode(mode);
    if (this.backgroundOverridden && !this.transparent && this.backdrop === "none" && !this.frameNone) {
      this.applyOpaqueBackground();
    }
  }

  private applyOpaqueBackground(): void {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return;
    }
    const bg = resolveSystemWindowBackground(this.owner.abilityContextRef());
    if (bg !== undefined) {
      try {
        sub.setWindowBackgroundColor(bg);
      } catch {}
    }
  }

  requestComponentFocus(componentId: string): boolean {
    const ui = this.ui;
    if (!ui || this.destroyed) {
      return false;
    }
    try {
      if (ui.getFrameNodeById(componentId) === null) {
        return false;
      }
    } catch {
      return false;
    }
    if (!this.visible || !this.focused) {
      this.pendingFocusId = componentId;
    }
    try {
      ui.getFocusController().requestFocus(componentId);
    } catch {
      this.pendingFocusId = componentId;
    }
    return true;
  }

  private flushPendingFocus(): void {
    const id = this.pendingFocusId;
    const ui = this.ui;
    if (!id || !ui || this.destroyed) {
      return;
    }
    try {
      ui.getFocusController().requestFocus(id);
      this.pendingFocusId = undefined;
    } catch {}
  }

  open(cmd: WireCommand): void {
    this.enqueue(async (): Promise<void> => {
      if (this.destroyed) {
        return;
      }
      try {
        await this.openInternal(cmd);
      } catch (error) {
        if (!this.destroyed) {
          this.cancelFocusableRestore();
          this.destroyed = true;
          this.pageBridge = undefined;
          const sub = this.win;
          this.win = undefined;
          this.ui = undefined;
          if (sub !== undefined) {
            this.unsubscribe(sub);
            try {
              sub.destroyWindow().catch((): void => {});
            } catch {}
          }
          this.owner.onSubWindowRemoved(this.windowId);
          if (!this.closingByHost) {
            this.owner.emitEvent(
              "sub-window-destroyed",
              JSON.stringify({ windowId: this.windowId }),
            );
          }
          this.owner.notifySubWindowLifecycleChanged();
        }
        throw error instanceof Error ? error : new Error(String(error));
      }
    });
  }

  setAttributes(cmd: WireCommand): void {
    this.enqueue(async (): Promise<void> => {
      if (this.destroyed || !this.win) {
        return;
      }
      await this.applyAttributesInternal(cmd);
    });
  }

  setTouchableAreas(touchable: boolean, rects: WireBoundsPayload[]): void {
    this.enqueue(async (): Promise<void> => {
      if (this.destroyed || !this.win) {
        return;
      }
      await applyWindowTouchableAreas(
        this.win,
        touchable,
        rects,
        this.ui ?? this.owner.mainUiContext(),
      );
    });
  }

  private async enforceAspectRatioInternal(): Promise<void> {
    const sub = this.win;
    const ratio = this.aspectRatio;
    if (!sub || this.destroyed || ratio === undefined || this.mode !== "normal") {
      return;
    }
    try {
      const props = sub.getWindowProperties();
      const rect = props.windowRect;
      const drawable = props.drawableRect;
      const chromeW = drawable.width > 0 ? Math.max(0, rect.width - drawable.width) : 0;
      const chromeH = drawable.height > 0 ? Math.max(0, rect.height - drawable.height) : 0;
      const contentW = Math.max(1, rect.width - chromeW);
      const contentH = Math.max(1, rect.height - chromeH);
      const targetContentH = Math.max(1, Math.round(contentW / ratio));
      if (Math.abs(targetContentH - contentH) <= 2) {
        return;
      }
      this.adjustingAspect = true;
      try {
        await sub.resize(contentW + chromeW, targetContentH + chromeH);
      } finally {
        this.adjustingAspect = false;
      }
      this.syncState();
    } catch {}
  }

  request(cmd: WireCommand): void {
    if (cmd.action === "focus" && !this.openedOnce) {
      this.pendingFocusOnOpen = true;
      return;
    }
    if (cmd.action === "setBounds") {
      this.pendingBounds = cmd;
      if (this.flushingBounds) {
        return;
      }
      this.flushingBounds = true;
      this.enqueue(async (): Promise<void> => {
        try {
          while (!this.destroyed && this.win && this.pendingBounds !== undefined) {
            const next = this.pendingBounds;
            this.pendingBounds = undefined;
            await this.applyBoundsInternal(next.x, next.y, next.width, next.height);
          }
        } finally {
          this.flushingBounds = false;
        }
      });
      return;
    }
    this.enqueue(async (): Promise<void> => {
      if (this.destroyed || !this.win) {
        return;
      }
      await this.applyRequestInternal(cmd);
    });
  }

  startMoving(): void {
    this.enqueue(async (): Promise<void> => {
      if (this.destroyed || !this.win) {
        return;
      }
      this.userPositioned = true;
      try {
        await this.win.startMoving();
      } catch {}
    });
  }

  toggleMaximize(): void {
    this.enqueue(async (): Promise<void> => {
      if (this.destroyed || !this.win) {
        return;
      }
      if (this.mode === "maximized" || this.mode === "fullScreen") {
        await this.setModeInternal("normal");
      } else {
        await this.setModeInternal("maximized");
      }
    });
  }

  close(): void {
    this.cancelFocusableRestore();
    this.closingByHost = true;
    this.destroyed = true;
    this.pageBridge = undefined;
    this.owner.onSubWindowRemoved(this.windowId);
    const sub = this.win;
    if (sub !== undefined) {
      this.win = undefined;
      this.ui = undefined;
      this.unsubscribe(sub);
      try {
        sub.destroyWindow().catch((): void => {});
      } catch {}
    }
  }

  private cancelFocusableRestore(): void {
    if (this.focusableRestoreTimer !== undefined) {
      clearTimeout(this.focusableRestoreTimer);
      this.focusableRestoreTimer = undefined;
    }
  }

  private scheduleFocusableRestore(sub: window.Window): void {
    this.cancelFocusableRestore();
    // SceneBoard's floating-window container activation finishes asynchronously ~10ms
    // after `showWindow` resolves; wait until that settles before re-enabling focusability
    // so non-activating windows (panels, `show()`) don't steal focus during activation.
    this.focusableRestoreTimer = setTimeout((): void => {
      this.focusableRestoreTimer = undefined;
      if (this.destroyed || this.win !== sub || !this.focusable) {
        return;
      }
      try {
        sub.setWindowFocusable(true).catch((): void => {});
      } catch {}
    }, 100);
  }

  private async ensureFocusableNow(sub: window.Window): Promise<void> {
    if (this.focusableRestoreTimer === undefined) {
      return;
    }
    this.cancelFocusableRestore();
    if (this.focusable) {
      try {
        await sub.setWindowFocusable(true);
      } catch {}
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue
      .then(task)
      .catch((error: Object): void => {
        console.warn(`[NSH] subwindow(${this.windowId}) command failed: ${String(error)}`);
      });
  }

  private async computeInitialRect(cmd: WireCommand): Promise<InitialSubWindowPlacement> {
    const parentWin =
      (cmd.parentWindowId !== undefined ? this.owner.getSubWindowRef(cmd.parentWindowId) : undefined) ??
      this.owner.mainWindowRef();
    let parentProps: window.WindowProperties | undefined = undefined;
    try {
      parentProps = parentWin.getWindowProperties();
    } catch {}
    const parentDisplayId = normalizeExplicitDisplayId(parentProps?.displayId);
    const screen = await resolveTargetDisplay(cmd.display, parentDisplayId);
    const area = await displayAvailableRectPx(screen);
    const scale = resolveWindowScaleFactor(
      screen,
      findCachedDisplayLayout(screen.id),
      this.owner.mainUiContext(),
    );
    const widthPx = Math.max(1, Math.round((cmd.width ?? 1) * scale));
    const heightPx = Math.max(1, Math.round((cmd.height ?? 1) * scale));

    const pos = cmd.position ?? "auto";
    if (pos === "at" && cmd.x !== undefined && cmd.y !== undefined) {
      this.userPositioned = true;
      const layouts = await ensureDisplayLayouts();
      const mapped = logicalToGlobalPxFromLayouts(
        layouts,
        cmd.x,
        cmd.y,
        cmd.display,
        parentDisplayId,
        this.owner.mainUiContext(),
      );
      const atScreen = mapped.screen ?? screen;
      const atScale = mapped.scale;
      return {
        rect: {
          left: Math.round(mapped.gx),
          top: Math.round(mapped.gy),
          width: Math.max(1, Math.round((cmd.width ?? 1) * atScale)),
          height: Math.max(1, Math.round((cmd.height ?? 1) * atScale)),
        },
        screen: atScreen,
      };
    }

    const parentRect = parentProps?.windowRect;
    const parentOrigin =
      parentProps !== undefined
        ? resolveParentWindowOrigin(parentWin, parentProps, screen)
        : undefined;

    let leftPx = area.left + Math.round((area.width - widthPx) / 2);
    let topPx = area.top + Math.round((area.height - heightPx) / 2);
    if (
      (pos === "parentCenter" && !cmd.display) ||
      (pos !== "center" && pos !== "parentCenter" && (cmd.kind === "popup" || cmd.kind === "overlay"))
    ) {
      if (parentRect !== undefined && parentOrigin !== undefined) {
        leftPx = Math.round(parentOrigin.x + (parentRect.width - widthPx) / 2);
        topPx = Math.round(parentOrigin.y + (parentRect.height - heightPx) / 2);
      }
    } else if (pos !== "center" && pos !== "parentCenter" && cmd.kind === "panel" && parentRect !== undefined && parentOrigin !== undefined) {
      const gap = Math.round(16 * scale);
      if (parentOrigin.x + parentRect.width + gap + widthPx <= area.left + area.width) {
        leftPx = parentOrigin.x + parentRect.width + gap;
      } else if (parentOrigin.x - gap - widthPx >= area.left) {
        leftPx = parentOrigin.x - gap - widthPx;
      } else {
        leftPx = area.left + Math.max(0, area.width - widthPx);
      }
      topPx = parentOrigin.y;
    } else if (pos !== "center" && pos !== "parentCenter" && !cmd.display && parentRect !== undefined && parentOrigin !== undefined) {
      const offset = ((this.owner.nextCascade() % 6) + 1) * Math.round(32 * scale);
      leftPx = parentOrigin.x + offset;
      topPx = parentOrigin.y + offset;
    }
    const clamped = clampPointInArea(leftPx, topPx, widthPx, heightPx, area);
    return { rect: { left: clamped.x, top: clamped.y, width: widthPx, height: heightPx }, screen };
  }

  private async openInternal(cmd: WireCommand): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.isModal = cmd.modal === true;
    this.frameNone = cmd.frame === "none";
    this.transparent = cmd.transparent === true;
    this.backdrop = cmd.backdrop ?? "none";
    this.titleBarHidden = cmd.titleBarStyle === "hidden";
    if (cmd.titleBarHeight !== undefined && cmd.titleBarHeight > 0) {
      this.requestedTitleBarHeight = cmd.titleBarHeight;
    }
    this.closeOnBlur = cmd.closeOnBlur === true;
    this.initialPosition = cmd.position ?? "auto";
    this.parentWindowId = cmd.parentWindowId;
    this.maximizable = cmd.maximizable !== false;
    this.minimizable = cmd.minimizable !== false;
    this.closable = cmd.closable !== false;
    this.focusable = cmd.focusable !== false;

    await this.owner.runWithAbilityVisibleForSubWindow(async (): Promise<void> => {
      if (this.destroyed) {
        return;
      }
      const placement = await this.computeInitialRect(cmd);
      const initialRect = placement.rect;
      const targetScreen = placement.screen;
      if (this.destroyed) {
        return;
      }
      const parentSub =
        this.parentWindowId !== undefined
          ? this.owner.getSubWindowRef(this.parentWindowId)
          : undefined;
      const createdOnMain = parentSub === undefined;
      const decorEnabled = !this.frameNone;
      const options: window.SubWindowOptions = {
        title: cmd.title ?? "",
        decorEnabled,
      };
      if (this.isModal) {
        options.isModal = true;
        if (deviceInfo.sdkApiVersion >= 14) {
          options.modalityType = window.ModalityType.WINDOW_MODALITY;
        }
      } else if (deviceInfo.sdkApiVersion >= 18) {
        options.zLevel = resolveSubWindowZLevel(cmd.kind, cmd.level);
        if (
          createdOnMain &&
          deviceInfo.sdkApiVersion >= 26 &&
          this.parentWindowId === undefined
        ) {
          // Only supported when the parent is the main window. Loosening the
          // z-level restriction lets independent subwindows stack and survive
          // independently of the parked/minimized main window.
          const rawOptions: ESObject = options;
          rawOptions["zLevelAboveParentLoosened"] = true;
        }
      }
      if (deviceInfo.sdkApiVersion >= 19) {
        options.maximizeSupported =
          this.maximizable &&
          cmd.kind !== "dialog" &&
          cmd.kind !== "popup" &&
          cmd.kind !== "overlay";
      }
      if (deviceInfo.sdkApiVersion >= 20) {
        options.outlineEnabled = !this.transparent && cmd.shadow !== false;
      }

      const subName = `nsh_sub_${this.windowId}_${Date.now()}`;
      const createOnHost = async (hostWin: window.Window): Promise<window.Window> => {
        const hostDisplayId = readWindowExplicitDisplayId(hostWin);
        const sameDisplay = hostDisplayId !== undefined && hostDisplayId === targetScreen.id;
        if (deviceInfo.sdkApiVersion >= 18) {
          if (sameDisplay) {
            options.windowRect = {
              left: initialRect.left - (targetScreen.x ?? 0),
              top: initialRect.top - (targetScreen.y ?? 0),
              width: initialRect.width,
              height: initialRect.height,
            };
          } else {
            const hostUi = resolveLiveWindowUiContext(hostWin, this.owner.mainUiContext());
            const hostScale = resolveScaleFactor(hostDisplayId, hostUi);
            options.windowRect = {
              left: 0,
              top: 0,
              width: Math.max(1, Math.round((cmd.width ?? 1) * hostScale)),
              height: Math.max(1, Math.round((cmd.height ?? 1) * hostScale)),
            };
          }
        }
        return await hostWin.createSubWindowWithOptions(subName, options);
      };

      let sub: window.Window;
      if (parentSub !== undefined) {
        try {
          sub = await createOnHost(parentSub);
        } catch (err) {
          const e = err instanceof Error ? err : new Error(String(err));
          if (this.destroyed || e.message.indexOf("is unavailable") >= 0) {
            throw e;
          }
          sub = await createOnHost(this.owner.mainWindowRef());
        }
      } else {
        sub = await createOnHost(this.owner.mainWindowRef());
      }
      if (this.destroyed) {
        try {
          await sub.destroyWindow();
        } catch {}
        return;
      }
      const abortIfDestroyed = async (): Promise<boolean> => {
        if (!this.destroyed) { return false; }
        this.unsubscribe(sub);
        this.win = undefined;
        this.pageBridge = undefined;
        try { await sub.destroyWindow(); } catch {}
        return true;
      };
      this.win = sub;
      try { this.defaultLimits = sub.getWindowLimits(); } catch {}
      this.subscribe(sub);

      const subDisplayId = readWindowExplicitDisplayId(sub);
      const onTargetDisplay = subDisplayId !== undefined && subDisplayId === targetScreen.id;
      const explicitCrossDisplay =
        cmd.display !== undefined && cmd.display.length > 0 && !onTargetDisplay;
      if (
        !onTargetDisplay ||
        (cmd.display !== undefined && cmd.display.length > 0) ||
        cmd.position === "at" ||
        deviceInfo.sdkApiVersion < 18
      ) {
        try {
          await moveWindowToGlobalPx(sub, initialRect.left, initialRect.top, targetScreen);
        } catch (err) {
          if (explicitCrossDisplay) {
            this.unsubscribe(sub);
            this.win = undefined;
            try { await sub.destroyWindow(); } catch {}
            throw err instanceof Error ? err : new Error(String(err));
          }
        }
      }
      if (await abortIfDestroyed()) { return; }
      const afterMoveDisplayId = readWindowExplicitDisplayId(sub);
      if (
        (!onTargetDisplay || deviceInfo.sdkApiVersion < 18) &&
        (afterMoveDisplayId === undefined || afterMoveDisplayId === targetScreen.id)
      ) {
        try { await sub.resize(initialRect.width, initialRect.height); } catch {}
      }
      if (await abortIfDestroyed()) { return; }

      const content = new NodeContent();
      const bridge = new SubWindowPageBridge(content, this.backdrop, this.owner.activeColorMode());
      this.pageBridge = bridge;
      const storage = new LocalStorage();
      storage.setOrCreate(NSH_SUBWINDOW_BRIDGE_KEY, bridge);
      await sub.loadContentByName(NSH_SUBWINDOW_ROUTE, storage);
      if (await abortIfDestroyed()) { return; }

      this.subscribeContentEvents(sub);

      try {
        this.ui = sub.getUIContext();
      } catch {}

      let platformWindowId = 0;
      try {
        platformWindowId = sub.getWindowProperties().id;
      } catch {}
      if (platformWindowId > 0) {
        this.platformWindowId = platformWindowId;
      }

      if (this.transparent || this.frameNone || this.backdrop !== "none") {
        this.backgroundOverridden = true;
        try {
          sub.setWindowBackgroundColor("#00000000");
        } catch {}
      }
      if (this.transparent && cmd.shadow === undefined && deviceInfo.sdkApiVersion >= 17) {
        this.shadowDisabled = true;
        try {
          sub.setWindowShadowRadius(0);
        } catch {}
      }
      await this.applyAttributesInternal(cmd);
      if (this.destroyed) {
        return;
      }

      const attached = this.owner.attachSubWindow(this.windowId, content, platformWindowId);
      if (!attached || this.destroyed) {
        this.destroyed = true;
        this.closingByHost = true;
        this.pageBridge = undefined;
        this.owner.onSubWindowRemoved(this.windowId);
        this.unsubscribe(sub);
        this.win = undefined;
        this.ui = undefined;
        try {
          await sub.destroyWindow();
        } catch {}
        return;
      }

      this.openedOnce = true;
      const shouldNotActivate =
        cmd.activate === false && !this.isModal && !this.pendingFocusOnOpen;
      const restoreFocusable = shouldNotActivate && this.focusable;
      if (restoreFocusable) {
        this.cancelFocusableRestore();
        try {
          await sub.setWindowFocusable(false);
        } catch {}
      }
      if (deviceInfo.sdkApiVersion >= 20 && shouldNotActivate) {
        try {
          await sub.showWindow({ focusOnShow: false });
        } catch {
          await sub.showWindow();
        }
      } else {
        await sub.showWindow();
      }
      if (this.destroyed) {
        return;
      }
      if (restoreFocusable) {
        this.scheduleFocusableRestore(sub);
      }

      if (this.transparent || this.frameNone || this.backdrop !== "none") {
        try {
          sub.setWindowBackgroundColor("#00000000");
        } catch {}
      }
      this.flushPendingFocus();
      if (cmd.mode && cmd.mode !== "normal") {
        await this.setModeInternal(cmd.mode);
      }
      this.syncTitleBar();
    });
    if (!this.destroyed) {
      this.refreshWindowProps();
      this.syncState();
      if (this.win !== undefined && (cmd.activate !== false || this.isModal)) {
        this.scheduleTrayMenuFocusRestore(this.win);
      }
    }
  }

  private subscribe(sub: window.Window): void {
    try {
      sub.on("windowRectChange", this.onRectChange);
    } catch {}
    if (deviceInfo.sdkApiVersion >= 20) {
      try {
        sub.on("rectChangeInGlobalDisplay", this.onRectChange);
      } catch {}
    }
    try {
      sub.on("windowStatusChange", this.onStatusChange);
    } catch {}
    try {
      sub.on("windowEvent", this.onWindowEvent);
    } catch {}
    try {
      sub.on("windowWillClose", this.onWindowWillClose);
    } catch {}
  }

  private subscribeContentEvents(sub: window.Window): void {
    if (this.titleButtonSubscribed) {
      return;
    }
    try {
      sub.on("windowTitleButtonRectChange", this.onTitleButtonRectChange);
      this.titleButtonSubscribed = true;
    } catch (error) {
      console.warn(
        `[NSH] subwindow(${this.windowId}) windowTitleButtonRectChange subscribe failed: ${String(error)}`,
      );
    }
  }

  private unsubscribe(sub: window.Window): void {
    try {
      sub.off("windowRectChange", this.onRectChange);
    } catch {}
    if (deviceInfo.sdkApiVersion >= 20) {
      try {
        sub.off("rectChangeInGlobalDisplay", this.onRectChange);
      } catch {}
    }
    try {
      sub.off("windowStatusChange", this.onStatusChange);
    } catch {}
    try {
      sub.off("windowEvent", this.onWindowEvent);
    } catch {}
    if (this.titleButtonSubscribed) {
      this.titleButtonSubscribed = false;
      try {
        sub.off("windowTitleButtonRectChange", this.onTitleButtonRectChange);
      } catch {}
    }
    try {
      sub.off("windowWillClose", this.onWindowWillClose);
    } catch {}
  }

  private applyWindowStatus(status: window.WindowStatusType): void {
    const next = windowStatusToState(status, this.mode);
    this.mode = next.mode;
    this.minimized = next.minimized;
  }

  private async applyAttributesInternal(cmd: WireCommand): Promise<void> {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return;
    }
    if (cmd.closeOnBlur !== undefined) {
      this.closeOnBlur = cmd.closeOnBlur;
    }
    if (cmd.transparent !== undefined) {
      this.transparent = cmd.transparent;
      if (this.transparent) {
        this.backgroundOverridden = true;
        try {
          sub.setWindowBackgroundColor("#00000000");
        } catch {}
      } else if (this.backgroundOverridden && this.backdrop === "none" && !this.frameNone) {
        this.applyOpaqueBackground();
      }
    }
    if (cmd.backdrop !== undefined) {
      this.backdrop = cmd.backdrop;
      this.pageBridge?.setBackdrop(this.backdrop);
      if (this.backdrop !== "none") {
        this.backgroundOverridden = true;
        try {
          sub.setWindowBackgroundColor("#00000000");
        } catch {}
      } else if (this.backgroundOverridden && !this.transparent && !this.frameNone) {
        this.applyOpaqueBackground();
      }
    }
    if (cmd.title !== undefined) {
      try {
        await sub.setWindowTitle(cmd.title);
      } catch {}
    }
    const buttonsChanged =
      cmd.maximizable !== undefined ||
      cmd.minimizable !== undefined ||
      cmd.closable !== undefined;
    if (cmd.maximizable !== undefined) {
      this.maximizable = cmd.maximizable;
    }
    if (cmd.minimizable !== undefined) {
      this.minimizable = cmd.minimizable;
    }
    if (cmd.closable !== undefined) {
      this.closable = cmd.closable;
    }
    const chromeState: WindowChromeState = {
      frameNone: this.frameNone,
      titleBarHidden: this.titleBarHidden,
      requestedTitleBarHeight: this.requestedTitleBarHeight,
      maximizable: this.maximizable,
      minimizable: this.minimizable,
      closable: this.closable,
      transparent: this.transparent,
      backdrop: this.backdrop,
      backgroundOverridden: this.backgroundOverridden,
    };
    const needsTitleBarSync = applyTitleBarAndFrameHelper(
      sub,
      cmd,
      chromeState,
      (): void => this.applyOpaqueBackground(),
      (payload: WireTitleBarPayload): void => this.emitTitleBar(payload),
    );
    this.frameNone = chromeState.frameNone;
    this.titleBarHidden = chromeState.titleBarHidden;
    this.requestedTitleBarHeight = chromeState.requestedTitleBarHeight;
    if (buttonsChanged && !this.frameNone) {
      try {
        sub.setWindowTitleButtonVisible(this.maximizable, this.minimizable, this.closable);
      } catch {}
    }
    if (needsTitleBarSync || (buttonsChanged && !this.frameNone && this.titleBarHidden)) {
      this.syncTitleBar();
    }

    if (cmd.minSize !== undefined || cmd.maxSize !== undefined) {
      const scale = resolveScaleFactor(
        sub.getWindowProperties().displayId,
        resolveLiveWindowUiContext(sub, this.ui ?? this.owner.mainUiContext()),
      );
      const limits = buildWindowLimits(cmd, scale, this.defaultLimits);
      if (limits !== undefined) {
        try {
          await sub.setWindowLimits(limits);
        } catch {}
      }
    }

    if (cmd.level !== undefined && !this.isModal) {
      if (deviceInfo.sdkApiVersion >= 20) {
        try {
          await sub.setSubWindowZLevel(resolveSubWindowZLevel(cmd.kind, cmd.level));
        } catch {}
      }
    }

    if (cmd.focusable !== undefined) {
      this.cancelFocusableRestore();
      this.focusable = cmd.focusable;
      try {
        await sub.setWindowFocusable(cmd.focusable);
      } catch {}
    }

    if (cmd.aspectRatio !== undefined) {
      this.aspectRatio =
        cmd.aspectRatio !== null && Number.isFinite(cmd.aspectRatio) && cmd.aspectRatio > 0
          ? cmd.aspectRatio
          : undefined;
      if (this.aspectRatio !== undefined && this.mode === "normal") {
        await this.enforceAspectRatioInternal();
      }
    }

    if (cmd.pointerEvents !== undefined && cmd.pointerEvents !== "box-none") {
      try {
        await sub.setWindowTouchable(cmd.pointerEvents !== "none");
      } catch {}
    }

    if (cmd.resizable !== undefined) {
      try {
        await sub.setResizeByDragEnabled(cmd.resizable);
      } catch {}
    }

    if (cmd.movable !== undefined) {
      try {
        sub.setWindowTitleMoveEnabled(cmd.movable);
      } catch {}
    }

    if (cmd.shadow !== undefined && deviceInfo.sdkApiVersion >= 17) {
      if (!cmd.shadow) {
        this.shadowDisabled = true;
        try {
          sub.setWindowShadowRadius(0);
        } catch {}
      } else if (this.shadowDisabled) {
        // HarmonyOS has no `getWindowShadowRadius` API; leave native shadow untouched unless
        // re-enabling after an explicit disable.
        this.shadowDisabled = false;
        const scale = resolveScaleFactor(
          sub.getWindowProperties().displayId,
          resolveLiveWindowUiContext(sub, this.ui ?? this.owner.mainUiContext()),
        );
        try {
          sub.setWindowShadowRadius(Math.round(16 * scale));
        } catch {}
      }
    }

    if (cmd.capture !== undefined) {
      try {
        await sub.setWindowPrivacyMode(!cmd.capture);
      } catch (error) {
        console.warn(`[NSH] subwindow setWindowPrivacyMode(${!cmd.capture}) failed: ${String(error)}`);
      }
    }
  }

  private refreshWindowProps(): void {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return;
    }
    try {
      this.visible = sub.isWindowShowing();
      this.focused = sub.isFocused();
      if (this.focused) {
        this.hadFocus = true;
      }
      this.applyWindowStatus(sub.getWindowStatus());
    } catch {}
  }

  private scheduleTrayMenuFocusRestore(sub: window.Window): void {
    if (!this.owner.wasTrayMenuClickedRecently()) {
      return;
    }
    setTimeout((): void => {
      if (
        this.destroyed ||
        this.hiddenByApp ||
        this.minimized ||
        this.win !== sub ||
        !this.owner.wasTrayMenuClickedRecently()
      ) {
        return;
      }
      try {
        if (!sub.isFocused()) {
          sub.showWindow().catch((): void => {});
        }
      } catch {}
    }, 180);
  }

  private async applyRequestInternal(cmd: WireCommand): Promise<void> {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return;
    }
    switch (cmd.action) {
      case "show":
        this.hiddenByApp = false;
        await this.owner.runWithAbilityVisibleForSubWindow(async (): Promise<void> => {
          if (this.destroyed) {
            return;
          }
          const restoreFocusable = !this.isModal && this.focusable;
          if (restoreFocusable) {
            this.cancelFocusableRestore();
            try {
              await sub.setWindowFocusable(false);
            } catch {}
          }
          if (deviceInfo.sdkApiVersion >= 20) {
            try {
              await sub.showWindow({ focusOnShow: false });
            } catch {
              try {
                await sub.showWindow();
              } catch {}
            }
          } else {
            try {
              await sub.showWindow();
            } catch {}
          }
          if (this.destroyed) {
            return;
          }
          if (restoreFocusable) {
            this.scheduleFocusableRestore(sub);
          }
        });
        if (!this.destroyed) {
          this.refreshWindowProps();
          this.syncState();
        }
        break;
      case "focus":
        this.hiddenByApp = false;
        await this.owner.runWithAbilityVisibleForSubWindow(async (): Promise<void> => {
          if (this.destroyed) {
            return;
          }
          await this.ensureFocusableNow(sub);
          try {
            if (sub.getWindowStatus() === window.WindowStatusType.MINIMIZE) {
              try {
                await sub.restore();
              } catch {
                try {
                  await sub.recover();
                } catch {}
              }
            }
          } catch {}
          if (this.destroyed) {
            return;
          }
          try {
            if (!sub.isWindowShowing() || !sub.isFocused()) {
              await sub.showWindow();
            }
          } catch {}
        });
        if (!this.destroyed) {
          this.refreshWindowProps();
          this.syncState();
          this.scheduleTrayMenuFocusRestore(sub);
        }
        break;
      case "hide":
        this.hiddenByApp = true;
        try {
          // Public HarmonyOS window.Window exposes minimize() without a separate hide() API;
          // hiddenByApp keeps hidden distinct from minimized in state reports to Rust.
          await sub.minimize();
        } catch {}
        this.visible = false;
        this.focused = false;
        this.syncState();
        break;
      case "minimize":
        this.hiddenByApp = false;
        try {
          await sub.minimize();
        } catch {}
        this.refreshWindowProps();
        this.syncState();
        break;
      case "restore":
        this.hiddenByApp = false;
        await this.owner.runWithAbilityVisibleForSubWindow(async (): Promise<void> => {
          if (this.destroyed) {
            return;
          }
          await this.ensureFocusableNow(sub);
          try {
            await sub.showWindow();
          } catch {}
          try {
            if (sub.getWindowStatus() === window.WindowStatusType.MINIMIZE) {
              try {
                await sub.restore();
              } catch {
                try {
                  await sub.recover();
                } catch {}
              }
              try {
                await sub.showWindow();
              } catch {}
            }
          } catch {}
        });
        if (!this.destroyed) {
          this.refreshWindowProps();
          this.syncState();
          this.scheduleTrayMenuFocusRestore(sub);
        }
        break;
      case "setMode":
        await this.setModeInternal(cmd.mode ?? "normal");
        break;
      case "setBounds":
        await this.applyBoundsInternal(cmd.x, cmd.y, cmd.width, cmd.height, cmd.display);
        break;
      case "setContentSize":
        await this.applyContentSizeInternal(cmd.width, cmd.height);
        break;
      case "setPlacement":
        await this.applyBoundsInternal(cmd.x, cmd.y, cmd.width, cmd.height, cmd.display);
        if (cmd.mode !== undefined && (cmd.mode !== "normal" || this.mode !== "normal")) {
          await this.setModeInternal(cmd.mode);
        }
        break;
      case "center":
        await this.centerInternal(false, undefined, undefined, cmd.display);
        break;
      case "requestAttention":
        // HarmonyOS public API 26 exposes no non-activating taskbar-flash or
        // dock-bounce API; RequestAttention must never restore, raise, or steal focus.
        break;
    }
  }

  private async setModeInternal(mode: string): Promise<void> {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return;
    }
    try {
      await setWindowModeHelper(sub, mode);
      this.syncState();
    } catch {}
  }

  private async applyBoundsInternal(
    x?: number,
    y?: number,
    width?: number,
    height?: number,
    displayHex?: string,
  ): Promise<void> {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return;
    }
    try {
      const moved = await applyWindowBoundsHelper(
        sub,
        this.ui ?? this.owner.mainUiContext(),
        this.mode,
        x,
        y,
        width,
        height,
        displayHex,
      );
      if (moved) {
        this.userPositioned = true;
      }
      this.syncState();
    } catch {}
  }

  private async applyContentSizeInternal(width?: number, height?: number): Promise<void> {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return;
    }
    try {
      if (inFlightTopologyRefresh !== undefined) {
        await inFlightTopologyRefresh;
      }
      if (this.destroyed) {
        return;
      }
      const props = sub.getWindowProperties();
      const rect = props.windowRect;
      const drawable = props.drawableRect;
      const scale = resolveScaleFactor(
        props.displayId,
        resolveLiveWindowUiContext(sub, this.ui ?? this.owner.mainUiContext()),
      );
      const chromeW = drawable.width > 0 ? Math.max(0, rect.width - drawable.width) : 0;
      const chromeH = drawable.height > 0 ? Math.max(0, rect.height - drawable.height) : 0;
      const targetW =
        width !== undefined ? Math.max(1, Math.round(width * scale) + chromeW) : rect.width;
      const targetH =
        height !== undefined ? Math.max(1, Math.round(height * scale) + chromeH) : rect.height;
      if (Math.abs(targetW - rect.width) <= 1 && Math.abs(targetH - rect.height) <= 1) {
        return;
      }
      await sub.resize(targetW, targetH);
      if (this.destroyed) {
        return;
      }
      if (
        !this.userPositioned &&
        (this.initialPosition === "center" || this.initialPosition === "parentCenter")
      ) {
        await this.centerInternal(this.initialPosition === "parentCenter", targetW, targetH);
      }
      this.syncState();
    } catch {}
  }

  private async centerInternal(
    onParent: boolean,
    overrideW?: number,
    overrideH?: number,
    displayHex?: string,
    propagateErrors: boolean = false,
  ): Promise<void> {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return;
    }
    try {
      const screen = await resolveTargetDisplay(displayHex, readWindowExplicitDisplayId(sub));
      const area = await displayAvailableRectPx(screen);
      if (this.destroyed) {
        return;
      }
      const props = sub.getWindowProperties();
      const rect = props.windowRect;
      const w = overrideW ?? rect.width;
      const h = overrideH ?? rect.height;
      let targetX = area.left + Math.round((area.width - w) / 2);
      let targetY = area.top + Math.round((area.height - h) / 2);
      if (onParent && !displayHex) {
        const parentWin =
          (this.parentWindowId !== undefined
            ? this.owner.getSubWindowRef(this.parentWindowId)
            : undefined) ?? this.owner.mainWindowRef();
        try {
          const parentProps = parentWin.getWindowProperties();
          const parentRect = parentProps.windowRect;
          const parentOrigin = resolveParentWindowOrigin(parentWin, parentProps, screen);
          targetX = Math.round(parentOrigin.x + (parentRect.width - w) / 2);
          targetY = Math.round(parentOrigin.y + (parentRect.height - h) / 2);
        } catch {}
      }
      const clamped = clampPointInArea(targetX, targetY, w, h, area);
      await moveWindowToGlobalPx(sub, clamped.x, clamped.y, screen);
      if (!this.destroyed) { this.syncState(); }
    } catch (err) {
      if (propagateErrors) {
        throw err instanceof Error ? err : new Error(String(err));
      }
    }
  }

  private syncTitleBar(): void {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return;
    }
    if (this.frameNone || !this.titleBarHidden) {
      this.emitTitleBar({ top: 0, right: 0, bottom: 0, left: 0 });
      return;
    }
    try {
      const rect = sub.getTitleButtonRect();
      this.reportTitleBar(rect);
    } catch {
      let height = this.requestedTitleBarHeight ?? 0;
      try {
        const decor = sub.getWindowDecorHeight();
        if (decor > 0) {
          height = Math.max(height, decor);
        }
      } catch {}
      this.emitTitleBar({ top: height, right: 0, bottom: 0, left: 0 });
    }
  }

  private reportTitleBar(rect: window.TitleButtonRect): void {
    const sub = this.win;
    let height = this.requestedTitleBarHeight ?? 0;
    if (sub) {
      try {
        const decor = sub.getWindowDecorHeight();
        if (decor > 0) {
          height = Math.max(height, decor);
        }
      } catch {}
    }
    const top = Math.max(height, rect.top + rect.height);
    const right = Math.max(0, rect.right + rect.width);
    this.emitTitleBar({ top, right, bottom: 0, left: 0 });
  }

  private emitTitleBar(payload: WireTitleBarPayload): void {
    if (this.destroyed) {
      return;
    }
    const json = JSON.stringify({
      windowId: this.windowId,
      top: payload.top,
      right: payload.right,
      bottom: payload.bottom,
      left: payload.left,
    });
    if (json !== this.lastTitleBarJson) {
      this.lastTitleBarJson = json;
      this.owner.emitEvent("sub-window-title-bar", json);
    }
  }

  refreshState(): void {
    this.syncState();
  }

  private syncState(): void {
    const sub = this.win;
    if (!sub || this.destroyed) {
      return;
    }
    try {
      const m = readWindowLogicalBounds(sub, this.ui ?? this.owner.mainUiContext());
      if (this.mode === "normal" && !this.minimized && m.bounds.width > 0 && m.bounds.height > 0) {
        this.normalBounds = m.bounds;
      }
      const state: WireWindowStatePayload = {
        mode: this.mode,
        minimized: this.minimized && !this.hiddenByApp,
        visible: this.visible && !this.minimized && !this.hiddenByApp,
        focused: this.focused && this.visible && !this.minimized && !this.hiddenByApp,
        bounds: m.bounds,
        contentBounds: m.contentBounds,
        normalBounds: this.normalBounds ?? m.bounds,
        displayName: m.displayName,
        scaleFactor: m.scale,
      };
      const json = JSON.stringify({ windowId: this.windowId, state });
      if (json !== this.lastStateJson) {
        this.lastStateJson = json;
        this.owner.emitEvent("sub-window-state", json);
      }
    } catch {}
  }
}

export class NativeDesktop {
  private readonly ui: UIContext;
  private readonly abilityContext: common.UIAbilityContext;
  private readonly mainWindow: window.Window;
  private readonly emit: (kind: string, payload: string) => void;
  private readonly attachSubWindowCb: (
    windowId: number,
    content: NodeContent,
    platformWindowId: number,
  ) => boolean;
  private readonly subWindows: Map<number, SubWindowHost> = new Map();
  private closed: boolean = false;
  private mainParked: boolean = false;
  private reopenEmittedWhileParked: boolean = false;
  private colorMode: ThemeColorMode = ThemeColorMode.SYSTEM;
  private lastDisplayId?: number;
  private readonly onDisplayMetricsChanged?: () => void;
  private nextCascadeIndex: number = 0;
  private frameNone: boolean = false;
  private transparent: boolean = false;
  private backdrop: string = "none";
  private backgroundOverridden: boolean = false;
  private titleBarHidden: boolean = false;
  private requestedTitleBarHeight?: number = undefined;
  private maximizable: boolean = true;
  private minimizable: boolean = true;
  private closable: boolean = true;
  private focused: boolean = true;
  private visible: boolean = true;
  private mode: string = "normal";
  private minimized: boolean = false;
  private hiddenByApp: boolean = false;
  private hiddenByAbility: boolean = false;
  private suppressMainShowEvents: number = 0;
  private suppressSecondInstanceUntilMs: number = 0;
  private trayMenuSuppressed: boolean = false;
  private trayMenuSuppressGen: number = 0;
  private trayMenuSuppressTimer?: number = undefined;
  private lastTrayMenuClickMs: number = 0;
  private mainWindowActivationWaiters: Array<() => void> = [];
  private normalBounds?: WireBoundsPayload;
  private defaultLimits?: window.WindowLimits;
  private mainQueue: Promise<void> = Promise.resolve();
  private pendingMainBounds?: WireCommand;
  private flushingMainBounds: boolean = false;
  private lastWindowStateJson: string = "";
  private lastTitleBarJson: string = "";
  private readonly popupMenus: NativeMenuCleanup = new NativeMenuCleanup();
  private readonly menuIconCache: Map<string, image.PixelMap | null> = new Map();
  private popupLease?: PopupMenuLease;
  private popupGeneration: number = 0;
  private readonly menuBarState: MenuBarState = new MenuBarState();
  private menuBarNode?: BuilderNode<[MenuBarContentParams]>;
  private menuBarTargetId?: number;
  private menuBarDropdown?: MenuBarDropdownLease;
  private menuOpenReported: boolean = false;
  private retiringMenuCount: number = 0;
  private activeMenuBarIndex: number = -1;
  private switchingMenuBar: boolean = false;
  private readonly attachNativeNodeCb?: (targetId: number, content: FrameNode | null) => boolean;
  private readonly retireNativeNodeCb?: (targetId: number) => boolean;
  private readonly onSubWindowLifecycleChanged?: () => void;
  private readonly tray?: TrayDriver;
  private systemQuitInterception: boolean = false;
  private nextSystemQuitToken: number = 0;
  private readonly pendingSystemQuits: Map<number, PendingSystemQuit> = new Map();

  private trayIsAdded(): boolean {
    return this.tray ? this.tray.isAdded() : false;
  }

  private traySettled(): Promise<void> {
    return this.tray ? this.tray.settled() : Promise.resolve();
  }

  onDisplayLayoutsUpdated(): void {
    if (this.closed) {
      return;
    }
    this.syncWindowState();
    this.subWindows.forEach((sub: SubWindowHost): void => {
      sub.refreshState();
    });
  }

  private readonly onDisplayTopologyChange = (_displayId: number): void => {
    void refreshLogicalDisplayLayouts();
  };

  private readonly onWindowRectChange = (_data: window.RectChangeOptions): void => {
    this.syncWindowState();
    syncEditorImeCursor();
    try {
      const displayId = this.mainWindow.getWindowProperties().displayId;
      if (displayId !== undefined && displayId !== this.lastDisplayId) {
        this.lastDisplayId = displayId;
        this.onDisplayMetricsChanged?.();
      }
    } catch {}
  };

  private readonly onWindowStatusChange = (status: window.WindowStatusType): void => {
    if (this.mainParked) {
      return;
    }
    this.applyWindowStatus(status);
    if (this.suppressMainShowEvents > 0) {
      return;
    }
    this.syncWindowState();
    if (!this.frameNone && this.titleBarHidden) {
      this.syncTitleBar();
    }
  };

  private readonly onWindowEvent = (event: window.WindowEventType): void => {
    if (event === window.WindowEventType.WINDOW_ACTIVE) {
      this.flushMainWindowActivationWaiters();
    }
    if (
      this.suppressMainShowEvents > 0 &&
      (event === window.WindowEventType.WINDOW_SHOWN ||
        event === window.WindowEventType.WINDOW_ACTIVE)
    ) {
      return;
    }
    if (
      (this.hiddenByApp || this.mainParked) &&
      (event === window.WindowEventType.WINDOW_SHOWN ||
        event === window.WindowEventType.WINDOW_ACTIVE) &&
      this.isMainWindowCurrentlyMinimized()
    ) {
      return;
    }
    if (this.mainParked) {
      if (
        event === window.WindowEventType.WINDOW_SHOWN ||
        event === window.WindowEventType.WINDOW_ACTIVE
      ) {
        if (!this.reopenEmittedWhileParked) {
          this.reopenEmittedWhileParked = true;
          this.emit("reopen", "{}");
        }
      } else if (
        event === window.WindowEventType.WINDOW_INACTIVE ||
        event === window.WindowEventType.WINDOW_HIDDEN
      ) {
        this.reopenEmittedWhileParked = false;
      }
      return;
    }
    switch (event) {
      case window.WindowEventType.WINDOW_SHOWN:
        this.visible = true;
        this.hiddenByApp = false;
        this.hiddenByAbility = false;
        break;
      case window.WindowEventType.WINDOW_ACTIVE:
        this.visible = true;
        this.focused = true;
        this.minimized = false;
        this.hiddenByApp = false;
        this.hiddenByAbility = false;
        break;
      case window.WindowEventType.WINDOW_INACTIVE:
        this.focused = false;
        break;
      case window.WindowEventType.WINDOW_HIDDEN:
        this.visible = false;
        this.focused = false;
        break;
    }
    this.syncWindowState();
  };

  private readonly onTitleButtonRectChange = (rect: window.TitleButtonRect): void => {
    if (!this.mainParked && !this.frameNone && this.titleBarHidden) {
      this.reportTitleBar(rect);
    }
  };

  private readonly onWindowWillClose = (): Promise<boolean> => {
    if (!this.closed) {
      if (this.mainParked) {
        // The main window is parked without a hosted logical window; keep the
        // Ability alive for surviving subwindows or tray-resident mode.
        this.enqueueMain(async (): Promise<void> => {
          if (this.mainParked) {
            try {
              await this.mainWindow.minimize();
            } catch {}
          }
        });
        return Promise.resolve(true);
      }
      if (!this.closable) {
        return Promise.resolve(true);
      }
      this.emit("close-press", JSON.stringify({ reason: "closeButton" }));
      // Always defer teardown to Rust so ClosePress, child windows, Closed, and Quit run cleanly.
      return Promise.resolve(true);
    }
    return Promise.resolve(false);
  };

  constructor(
    ui: UIContext,
    abilityContext: common.UIAbilityContext,
    mainWindow: window.Window,
    emit: (kind: string, payload: string) => void,
    attachSubWindow: (
      windowId: number,
      content: NodeContent,
      platformWindowId: number,
    ) => boolean,
    onDisplayMetricsChanged?: () => void,
    attachNativeNode?: (targetId: number, content: FrameNode | null) => boolean,
    retireNativeNode?: (targetId: number) => boolean,
    onSubWindowLifecycleChanged?: () => void,
  ) {
    this.ui = ui;
    this.abilityContext = abilityContext;
    this.mainWindow = mainWindow;
    this.emit = emit;
    this.attachSubWindowCb = attachSubWindow;
    this.onDisplayMetricsChanged = onDisplayMetricsChanged;
    this.attachNativeNodeCb = attachNativeNode;
    this.retireNativeNodeCb = retireNativeNode;
    this.onSubWindowLifecycleChanged = onSubWindowLifecycleChanged;
    const trayHost: NativeTrayHost = {
      isClosed: (): boolean => this.closed,
      isMainParked: (): boolean => this.mainParked,
      showMainWindow: (): void => {
        this.revealMainWindow();
      },
      onRightMenuWillSelect: (): void => {
        this.lastTrayMenuClickMs = Date.now();
        this.noteInternalAbilityTransition(800);
        this.beginTrayMenuMainHideGuard();
      },
      runForTrayRemoval: async (
        remove: (retryOnBackground: boolean) => Promise<void>,
      ): Promise<void> => {
        const needsForegroundBridge =
          !this.closed &&
          (this.hiddenByAbility ||
            ((this.hiddenByApp || this.mainParked) && !this.hasAnyVisibleWindow()));
        if (needsForegroundBridge) {
          await this.transitionAbilityToMinimizedMainAsync(async (): Promise<void> => {
            await remove(true);
          });
        } else {
          await remove(false);
        }
      },
      emit: (kind: string, payload: string): void => this.emit(kind, payload),
    };
    this.tray = createTray(abilityContext, trayHost);
    try {
      this.lastDisplayId = mainWindow.getWindowProperties().displayId;
    } catch {}
    try {
      this.visible = mainWindow.isWindowShowing();
      this.focused = mainWindow.isFocused();
    } catch {}
    try {
      this.applyWindowStatus(mainWindow.getWindowStatus());
    } catch {}
    try {
      this.defaultLimits = mainWindow.getWindowLimits();
    } catch {}
    this.subscribe();
    activeDesktopHosts.push(this);
    this.syncWindowState();
    void refreshLogicalDisplayLayouts();
  }

  isSystemQuitIntercepted(): boolean {
    return !this.closed && this.systemQuitInterception;
  }

  isMainWindowParked(): boolean {
    return !this.closed && this.mainParked;
  }

  private isDarkTheme(): boolean {
    if (this.colorMode === ThemeColorMode.DARK) {
      return true;
    }
    if (this.colorMode === ThemeColorMode.LIGHT) {
      return false;
    }
    return (
      this.abilityContext.config?.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK
    );
  }

  resolveMenuItemIcon(icon?: WireTrayIcon, uiContext?: UIContext): image.PixelMap | undefined {
    if (this.closed || icon === undefined) {
      return undefined;
    }
    const dark = this.isDarkTheme();
    const rawBase64 =
      icon.format === "rgba"
        ? dark
          ? icon.whiteBase64
          : icon.blackBase64
        : icon.dataBase64;
    if (rawBase64 === undefined || rawBase64.length === 0) {
      return undefined;
    }
    let targetPx = 32;
    if (icon.format === "encoded") {
      const activeUi = uiContext ?? this.ui;
      try {
        const px = Math.round(activeUi.vp2px(16));
        if (Number.isFinite(px)) {
          targetPx = Math.min(128, Math.max(16, px));
        }
      } catch {}
    }
    const cacheKey =
      icon.format === "encoded"
        ? `encoded:${targetPx}:${rawBase64}`
        : `${icon.format}:${icon.width ?? 0}x${icon.height ?? 0}:${dark ? 1 : 0}:${rawBase64}`;
    if (this.menuIconCache.has(cacheKey)) {
      const cached = this.menuIconCache.get(cacheKey);
      return cached !== null && cached !== undefined ? cached : undefined;
    }
    if (this.menuIconCache.size >= 128) {
      const oldestKey = this.menuIconCache.keys().next().value as string | undefined;
      if (oldestKey !== undefined) {
        const evicted = this.menuIconCache.get(oldestKey);
        this.menuIconCache.delete(oldestKey);
        if (evicted !== null && evicted !== undefined) {
          evicted.release().catch((): void => {});
        }
      }
    }
    let decoded: image.PixelMap | null = null;
    try {
      const bytes = new util.Base64Helper().decodeSync(rawBase64);
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      if (icon.format === "rgba" && icon.width && icon.height) {
        decoded = image.createPixelMapSync(buf, {
          size: { width: icon.width, height: icon.height },
          srcPixelFormat: image.PixelMapFormat.RGBA_8888,
          pixelFormat: image.PixelMapFormat.RGBA_8888,
          alphaType: image.AlphaType.PREMUL,
        });
      } else if (icon.format === "encoded") {
        const source = image.createImageSource(buf);
        try {
          decoded = source.createPixelMapSync({
            desiredSize: { width: targetPx, height: targetPx },
            desiredPixelFormat: image.PixelMapFormat.RGBA_8888,
          });
        } finally {
          source.release().catch((): void => {});
        }
      }
    } catch {
      decoded = null;
    }
    this.menuIconCache.set(cacheKey, decoded);
    return decoded !== null ? decoded : undefined;
  }

  requestSystemQuit(): Promise<AbilityConstant.PrepareTermination> {
    if (this.closed || !this.systemQuitInterception) {
      return Promise.resolve(AbilityConstant.PrepareTermination.TERMINATE_IMMEDIATELY);
    }
    const token = ++this.nextSystemQuitToken;
    return new Promise<AbilityConstant.PrepareTermination>((resolve): void => {
      const timerId = setTimeout((): void => {
        const pending = this.pendingSystemQuits.get(token);
        if (pending === undefined) {
          return;
        }
        this.pendingSystemQuits.delete(token);
        if (!this.closed) {
          this.emit("system-quit-timeout", JSON.stringify({ token }));
        }
        pending.resolve(AbilityConstant.PrepareTermination.CANCEL);
      }, SYSTEM_QUIT_TIMEOUT_MS);
      this.pendingSystemQuits.set(token, { resolve, timerId });
      this.emit("system-quit-request", JSON.stringify({ token }));
    });
  }

  private resolveSystemQuit(token: number | undefined, allow: boolean): void {
    if (token === undefined) {
      return;
    }
    const pending = this.pendingSystemQuits.get(token);
    if (pending === undefined) {
      return;
    }
    this.pendingSystemQuits.delete(token);
    clearTimeout(pending.timerId);
    pending.resolve(
      allow
        ? AbilityConstant.PrepareTermination.TERMINATE_IMMEDIATELY
        : AbilityConstant.PrepareTermination.CANCEL,
    );
  }

  private resolveAllSystemQuits(allow: boolean): void {
    const choice = allow
      ? AbilityConstant.PrepareTermination.TERMINATE_IMMEDIATELY
      : AbilityConstant.PrepareTermination.CANCEL;
    const entries = Array.from(this.pendingSystemQuits.values());
    this.pendingSystemQuits.clear();
    for (let i = 0; i < entries.length; i++) {
      clearTimeout(entries[i].timerId);
      entries[i].resolve(choice);
    }
  }

  mainWindowRef(): window.Window {
    return this.mainWindow;
  }

  mainUiContext(): UIContext {
    return this.ui;
  }

  abilityContextRef(): common.UIAbilityContext {
    return this.abilityContext;
  }

  getSubWindowRef(windowId: number): window.Window | undefined {
    return this.subWindows.get(windowId)?.windowRef();
  }

  getSubWindowUIContext(windowId: number): UIContext | undefined {
    return this.subWindows.get(windowId)?.uiContext();
  }

  queryWindowDisplayId(platformWindowId: number): number | undefined {
    if (this.closed) { return undefined; }
    if (platformWindowId === 0) { return readWindowExplicitDisplayId(this.mainWindow); }
    if (platformWindowId > 0) {
      for (const sub of this.subWindows.values()) {
        if (sub.currentPlatformWindowId() === platformWindowId) { return sub.currentDisplayId(); }
      }
      try {
        const mainProps = this.mainWindow.getWindowProperties();
        if (mainProps.id === platformWindowId) { return normalizeExplicitDisplayId(mainProps.displayId); }
      } catch {}
    }
    return undefined;
  }

  nextCascade(): number {
    return this.nextCascadeIndex++;
  }

  activeColorMode(): ThemeColorMode {
    return this.colorMode;
  }

  emitEvent(kind: string, payload: string): void {
    if (!this.closed) {
      this.emit(kind, payload);
    }
  }

  attachSubWindow(windowId: number, content: NodeContent, platformWindowId: number): boolean {
    if (this.closed) {
      return false;
    }
    return this.attachSubWindowCb(windowId, content, platformWindowId);
  }

  onSubWindowRemoved(windowId: number): void {
    this.subWindows.delete(windowId);
    if (this.popupLease !== undefined && this.popupLease.windowId === windowId) {
      this.popupLease.disappeared = true;
      this.closePopupMenuOnly();
    }
    if (
      !this.closed &&
      this.subWindows.size === 0 &&
      this.trayIsAdded() &&
      (this.hiddenByApp || this.mainParked) &&
      !this.hiddenByAbility
    ) {
      this.enqueueMain(async (): Promise<void> => {
        await this.traySettled();
        if (
          this.closed ||
          this.subWindows.size > 0 ||
          !this.trayIsAdded() ||
          (!this.hiddenByApp && !this.mainParked) ||
          this.hiddenByAbility
        ) {
          return;
        }
        try {
          await this.abilityContext.hideAbility();
          this.hiddenByAbility = true;
          if (!this.trayIsAdded() || this.subWindows.size > 0) {
            await this.transitionAbilityToMinimizedMainAsync();
          }
          if (!this.mainParked) {
            this.visible = false;
            this.focused = false;
            this.syncWindowState();
          }
        } catch {}
      });
    }
  }

  updateWindowCursor(windowId: number, style?: pointer.PointerStyle): void {
    this.subWindows.get(windowId)?.updateCursor(style);
  }

  resolveComponentUIContext(componentId: string): UIContext | undefined {
    const hosts = Array.from(this.subWindows.values());
    for (let i = 0; i < hosts.length; i++) {
      const ui = hosts[i].uiContext();
      if (ui === undefined) {
        continue;
      }
      try {
        if (ui.getFrameNodeById(componentId) !== null) {
          return ui;
        }
      } catch {}
    }
    return undefined;
  }

  setColorMode(mode: ThemeColorMode): void {
    this.colorMode = mode;
    this.menuBarState.colorMode = mode;
    if (this.backgroundOverridden && !this.transparent && this.backdrop === "none" && !this.frameNone) {
      this.applyOpaqueBackground();
    }
    this.subWindows.forEach((sub: SubWindowHost): void => {
      sub.setColorMode(mode);
    });
  }

  private applyOpaqueBackground(): void {
    const bg = resolveSystemWindowBackground(this.abilityContext);
    if (bg !== undefined) {
      try {
        this.mainWindow.setWindowBackgroundColor(bg);
      } catch {}
    }
  }

  requestComponentFocus(componentId: string): boolean {
    const hosts = Array.from(this.subWindows.values());
    for (let i = 0; i < hosts.length; i++) {
      if (hosts[i].requestComponentFocus(componentId)) {
        return true;
      }
    }
    return false;
  }

  windowWidthVp(): number {
    try {
      const rect = this.mainWindow.getWindowProperties().windowRect;
      return this.ui.px2vp(rect.width);
    } catch {
      return 0;
    }
  }

  windowHeightVp(): number {
    try {
      const rect = this.mainWindow.getWindowProperties().windowRect;
      return this.ui.px2vp(rect.height);
    } catch {
      return 0;
    }
  }

  execute(json: string): void {
    if (this.closed) {
      return;
    }
    let cmd: WireCommand;
    try {
      cmd = JSON.parse(json) as WireCommand;
    } catch (error) {
      console.warn(`[NSH] invalid desktop command: ${String(error)}`);
      return;
    }
    switch (cmd.op) {
      case "openSubWindow":
        if (cmd.windowId !== undefined) {
          this.openSubWindow(cmd);
        }
        break;
      case "closeSubWindow":
        if (cmd.windowId !== undefined) {
          this.closeSubWindow(cmd.windowId);
        }
        break;
      case "setAttributes":
        if (cmd.windowId !== undefined) {
          this.subWindows.get(cmd.windowId)?.setAttributes(cmd);
        } else {
          this.applyAttributes(cmd);
        }
        break;
      case "request":
        if (cmd.windowId !== undefined) {
          this.subWindows.get(cmd.windowId)?.request(cmd);
        } else {
          this.applyRequest(cmd);
        }
        break;
      case "popupMenu":
        this.openPopupMenu(
          cmd.windowId,
          cmd.generation ?? 0,
          cmd.x,
          cmd.y,
          cmd.items ?? [],
        );
        break;
      case "closePopupMenu":
        this.closePopupMenuOnly();
        break;
      case "setMenuBar":
        this.updateMenuBar(cmd.visible === true, cmd.targetId, cmd.items ?? [], cmd.openIndex);
        break;
      case "setTray":
        this.tray?.enqueueSet(cmd);
        break;
      case "removeTray":
        this.tray?.enqueueRemove();
        break;
      case "setTouchableAreas":
        if (cmd.windowId !== undefined) {
          this.subWindows.get(cmd.windowId)?.setTouchableAreas(
            cmd.touchable === true,
            cmd.rects ?? [],
          );
        } else {
          const touchable = cmd.touchable === true;
          const rects = cmd.rects ?? [];
          this.enqueueMain(async (): Promise<void> => {
            await applyWindowTouchableAreas(this.mainWindow, touchable, rects, this.ui);
          });
        }
        break;
      case "startMoving":
        if (cmd.windowId !== undefined) {
          this.subWindows.get(cmd.windowId)?.startMoving();
        } else {
          try {
            this.mainWindow.startMoving().catch((): void => {});
          } catch {}
        }
        break;
      case "toggleMaximize":
        if (cmd.windowId !== undefined) {
          this.subWindows.get(cmd.windowId)?.toggleMaximize();
        } else {
          this.toggleMaximize();
        }
        break;
      case "applyMainWindowLaunch":
        this.enqueueMain(async (): Promise<void> => {
          await this.applyMainWindowLaunchAsync(cmd);
        });
        break;
      case "parkMainWindow":
        this.parkMainWindow(cmd.hasOpenSubWindows === true || this.subWindows.size > 0);
        break;
      case "unparkMainWindow":
        this.unparkMainWindow();
        break;
      case "setSystemQuitInterception":
        this.systemQuitInterception = cmd.enabled === true;
        break;
      case "resolveSystemQuit":
        this.resolveSystemQuit(cmd.token, cmd.allow === true);
        break;
      case "quit":
        this.resolveAllSystemQuits(true);
        this.removeMenuBar();
        this.closePopupMenuOnly();
        this.tray?.removeSync();
        this.closeAllSubWindows();
        this.abilityContext.terminateSelf().catch((): void => {});
        break;
      case "restart":
        this.resolveAllSystemQuits(true);
        this.removeMenuBar();
        this.closePopupMenuOnly();
        this.tray?.removeSync();
        this.closeAllSubWindows();
        try {
          const bundleName = this.abilityContext.abilityInfo?.bundleName ?? "";
          const abilityName = this.abilityContext.abilityInfo?.name ?? "EntryAbility";
          this.abilityContext.getApplicationContext().restartApp({ bundleName, abilityName });
        } catch {
          this.abilityContext.terminateSelf().catch((): void => {});
        }
        break;
    }
  }

  private openSubWindow(cmd: WireCommand): void {
    const windowId = cmd.windowId;
    if (windowId === undefined) {
      return;
    }
    this.closeSubWindow(windowId);
    const host = new SubWindowHost(this, windowId);
    this.subWindows.set(windowId, host);
    host.open(cmd);
  }

  private closeSubWindow(windowId: number): void {
    const existing = this.subWindows.get(windowId);
    if (existing !== undefined) {
      existing.close();
    }
  }

  private closeAllSubWindows(): void {
    const entries = Array.from(this.subWindows.values());
    this.subWindows.clear();
    for (let i = 0; i < entries.length; i++) {
      entries[i].close();
    }
  }

  selectMenuItem(generation: number, id: number, role?: string): void {
    if (this.closed) {
      return;
    }
    if (generation === 0) {
      this.closeMenuBarDropdown(false);
      this.emit("menu-select", JSON.stringify({ generation: 0, id, role }));
      return;
    }
    this.selectPopupMenuItem(generation, id, role);
  }

  clickMenuBarTrigger(triggerIndex: number, item: WireMenuItem): void {
    if (this.closed || item.enabled === false) {
      return;
    }
    if (item.kind === "submenu" && (item.items?.length ?? 0) > 0) {
      if (this.activeMenuBarIndex === triggerIndex && this.menuBarDropdown !== undefined) {
        this.closeMenuBarDropdown(true);
        return;
      }
      this.openMenuBarDropdown(triggerIndex, `nsh-menubar-item-${triggerIndex}`, item.items ?? []);
    } else if (item.kind !== "submenu") {
      this.selectMenuItem(0, item.id ?? 0, item.role);
    }
  }

  hoverMenuBarTrigger(triggerIndex: number, item: WireMenuItem): void {
    if (
      this.closed ||
      this.activeMenuBarIndex < 0 ||
      this.activeMenuBarIndex === triggerIndex ||
      item.enabled === false ||
      item.kind !== "submenu" ||
      (item.items?.length ?? 0) === 0
    ) {
      return;
    }
    this.openMenuBarDropdown(triggerIndex, `nsh-menubar-item-${triggerIndex}`, item.items ?? []);
  }

  stepMenuBarDropdown(delta: number): void {
    if (this.closed || this.activeMenuBarIndex < 0) {
      return;
    }
    const items = this.menuBarState.items;
    const count = items.length;
    if (count === 0) {
      return;
    }
    for (let step = 1; step <= count; step++) {
      const idx = (this.activeMenuBarIndex + delta * step + count * step) % count;
      const candidate = items[idx];
      if (
        candidate.kind === "submenu" &&
        candidate.enabled !== false &&
        (candidate.items?.length ?? 0) > 0
      ) {
        if (idx !== this.activeMenuBarIndex) {
          this.openMenuBarDropdown(idx, `nsh-menubar-item-${idx}`, candidate.items ?? []);
        }
        return;
      }
    }
  }

  openMenuBarDropdown(triggerIndex: number, anchorId: string, items: WireMenuItem[]): void {
    if (this.closed || items.length === 0) {
      this.closeMenuBarDropdown(false);
      return;
    }
    let anchorUniqueId = 0;
    try {
      const frame = this.ui.getFrameNodeById(anchorId);
      if (frame === null) {
        return;
      }
      anchorUniqueId = frame.getUniqueId();
    } catch {
      return;
    }
    const hadNoDropdown = this.menuBarDropdown === undefined;
    this.switchingMenuBar = !hadNoDropdown;
    if (hadNoDropdown && !this.closed) {
      this.emit("menu-will-open", "{}");
    }
    this.closeMenuBarDropdown(false);
    this.switchingMenuBar = false;
    const menuContent = new ComponentContent<PopupMenuContentParams>(
      this.ui,
      wrapBuilder(desktopPopupMenuBuilder),
      {
        owner: this,
        generation: 0,
        items,
        colorMode: this.colorMode,
      },
      { nestingBuilderSupported: true },
    );
    const lease: MenuBarDropdownLease = {
      triggerIndex,
      menuContent,
      opening: Promise.resolve(),
      retired: false,
      disappeared: false,
    };
    this.menuBarDropdown = lease;
    this.syncDesktopMenuOpen();
    this.activeMenuBarIndex = triggerIndex;
    this.menuBarState.activeIndex = triggerIndex;
    const options: MenuOptions = {
      placement: Placement.BottomLeft,
      showInSubWindow: true,
      backgroundBlurStyle: BlurStyle.COMPONENT_ULTRA_THICK,
      backgroundBlurStyleOptions: { colorMode: this.colorMode },
      onDisappear: (): void => {
        lease.disappeared = true;
        const wasActive = this.menuBarDropdown === lease;
        this.retireMenuBarDropdown(lease);
        if (wasActive && !this.switchingMenuBar && !this.closed) {
          this.emit("menu-bar-dismiss", "{}");
        }
      },
    };
    lease.opening = this.ui
      .getPromptAction()
      .openMenu(menuContent, { id: anchorUniqueId }, options);
    lease.opening.catch((error: Error): void => {
      lease.disappeared = true;
      console.error(`[NSH] desktop menu bar dropdown failed: ${String(error)}`);
      const wasActive = this.menuBarDropdown === lease;
      this.retireMenuBarDropdown(lease);
      if (wasActive && !this.switchingMenuBar && !this.closed) {
        this.emit("menu-bar-dismiss", "{}");
      }
    });
  }

  private closeMenuBarDropdown(notifyDismiss: boolean): void {
    const lease = this.menuBarDropdown;
    if (lease === undefined) {
      return;
    }
    this.retireMenuBarDropdown(lease);
    this.menuBarDropdown = undefined;
    this.syncDesktopMenuOpen();
    this.activeMenuBarIndex = -1;
    this.menuBarState.activeIndex = -1;
    if (notifyDismiss && !this.closed) {
      this.emit("menu-bar-dismiss", "{}");
    }
  }

  private retireMenuBarDropdown(lease: MenuBarDropdownLease): void {
    const shouldRetire = !lease.retired;
    if (shouldRetire) {
      lease.retired = true;
      this.retiringMenuCount += 1;
    }
    if (this.menuBarDropdown === lease) {
      this.menuBarDropdown = undefined;
      this.syncDesktopMenuOpen();
      this.activeMenuBarIndex = -1;
      this.menuBarState.activeIndex = -1;
    }
    if (!shouldRetire) {
      return;
    }
    this.popupMenus.retire(
      lease,
      lease.opening,
      (): Promise<void> =>
        lease.disappeared
          ? Promise.resolve()
          : this.ui
              .getPromptAction()
              .closeMenu(lease.menuContent)
              .catch((): void => {}),
      (): void => {
        try {
          lease.menuContent.dispose();
        } catch {}
        this.retiringMenuCount = Math.max(0, this.retiringMenuCount - 1);
        this.syncDesktopMenuOpen();
      },
    );
  }

  selectPopupMenuItem(generation: number, id: number, role?: string): void {
    if (this.closed || generation !== this.popupGeneration) {
      return;
    }
    if (this.popupLease !== undefined && this.popupLease.generation === generation) {
      this.popupLease.settled = true;
    }
    this.closePopupMenuOnly();
    this.emit("menu-select", JSON.stringify({ generation, id, role }));
  }

  dismissPopupMenu(generation: number): void {
    if (this.closed || generation !== this.popupGeneration) {
      return;
    }
    if (this.popupLease !== undefined && this.popupLease.generation === generation) {
      this.popupLease.settled = true;
    }
    this.closePopupMenuOnly();
    this.emit("menu-close", JSON.stringify({ generation }));
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const hostIndex = activeDesktopHosts.indexOf(this);
    if (hostIndex >= 0) {
      activeDesktopHosts.splice(hostIndex, 1);
    }
    this.systemQuitInterception = false;
    this.resolveAllSystemQuits(true);
    this.cancelTrayMenuMainHideGuard();
    this.flushMainWindowActivationWaiters();
    this.removeMenuBar();
    this.closePopupMenuOnly();
    this.syncDesktopMenuOpen();
    void this.popupMenus.settled();
    this.menuIconCache.forEach((pixelMap: image.PixelMap | null): void => {
      if (pixelMap !== null) {
        pixelMap.release().catch((): void => {});
      }
    });
    this.menuIconCache.clear();
    this.closeAllSubWindows();
    this.tray?.removeSync();
    try {
      this.mainWindow.off("windowRectChange", this.onWindowRectChange);
    } catch {}
    if (deviceInfo.sdkApiVersion >= 20) {
      try {
        this.mainWindow.off("rectChangeInGlobalDisplay", this.onWindowRectChange);
      } catch {}
    }
    try {
      this.mainWindow.off("windowStatusChange", this.onWindowStatusChange);
    } catch {}
    try {
      this.mainWindow.off("windowEvent", this.onWindowEvent);
    } catch {}
    try {
      this.mainWindow.off("windowTitleButtonRectChange", this.onTitleButtonRectChange);
    } catch {}
    try {
      this.mainWindow.off("windowWillClose", this.onWindowWillClose);
    } catch {}
    try {
      display.off("add", this.onDisplayTopologyChange);
    } catch {}
    try {
      display.off("remove", this.onDisplayTopologyChange);
    } catch {}
    try {
      display.off("change", this.onDisplayTopologyChange);
    } catch {}
  }

  private subscribe(): void {
    try {
      display.on("add", this.onDisplayTopologyChange);
    } catch {}
    try {
      display.on("remove", this.onDisplayTopologyChange);
    } catch {}
    try {
      display.on("change", this.onDisplayTopologyChange);
    } catch {}
    try {
      this.mainWindow.on("windowRectChange", this.onWindowRectChange);
    } catch {}
    if (deviceInfo.sdkApiVersion >= 20) {
      try {
        this.mainWindow.on("rectChangeInGlobalDisplay", this.onWindowRectChange);
      } catch {}
    }
    try {
      this.mainWindow.on("windowStatusChange", this.onWindowStatusChange);
    } catch {}
    try {
      this.mainWindow.on("windowEvent", this.onWindowEvent);
    } catch {}
    try {
      this.mainWindow.on("windowTitleButtonRectChange", this.onTitleButtonRectChange);
    } catch {}
    try {
      this.mainWindow.on("windowWillClose", this.onWindowWillClose);
    } catch {}
  }

  private applyWindowStatus(status: window.WindowStatusType): void {
    const next = windowStatusToState(status, this.mode);
    this.mode = next.mode;
    this.minimized = next.minimized;
  }

  private applyAttributes(cmd: WireCommand): void {
    if (cmd.title !== undefined) {
      try {
        this.mainWindow.setWindowTitle(cmd.title).catch((): void => {});
      } catch {}
    }
    if (cmd.transparent !== undefined) {
      this.transparent = cmd.transparent;
      if (this.transparent) {
        this.backgroundOverridden = true;
        try {
          this.mainWindow.setWindowBackgroundColor("#00000000");
        } catch {}
      } else if (this.backgroundOverridden && this.backdrop === "none" && !this.frameNone) {
        this.applyOpaqueBackground();
      }
    }
    if (cmd.backdrop !== undefined) {
      this.backdrop = cmd.backdrop;
      if (this.backdrop !== "none") {
        this.backgroundOverridden = true;
        try {
          this.mainWindow.setWindowBackgroundColor("#00000000");
        } catch {}
      } else if (this.backgroundOverridden && !this.transparent && !this.frameNone) {
        this.applyOpaqueBackground();
      }
    }
    const buttonsChanged =
      cmd.maximizable !== undefined ||
      cmd.minimizable !== undefined ||
      cmd.closable !== undefined;
    if (cmd.maximizable !== undefined) {
      this.maximizable = cmd.maximizable;
    }
    if (cmd.minimizable !== undefined) {
      this.minimizable = cmd.minimizable;
    }
    if (cmd.closable !== undefined) {
      this.closable = cmd.closable;
    }
    const chromeState: WindowChromeState = {
      frameNone: this.frameNone,
      titleBarHidden: this.titleBarHidden,
      requestedTitleBarHeight: this.requestedTitleBarHeight,
      maximizable: this.maximizable,
      minimizable: this.minimizable,
      closable: this.closable,
      transparent: this.transparent,
      backdrop: this.backdrop,
      backgroundOverridden: this.backgroundOverridden,
    };
    const needsTitleBarSync = applyTitleBarAndFrameHelper(
      this.mainWindow,
      cmd,
      chromeState,
      (): void => this.applyOpaqueBackground(),
      (payload: WireTitleBarPayload): void => this.emitTitleBar(payload),
    );
    this.frameNone = chromeState.frameNone;
    this.titleBarHidden = chromeState.titleBarHidden;
    this.requestedTitleBarHeight = chromeState.requestedTitleBarHeight;
    if (buttonsChanged && !this.frameNone) {
      try {
        this.mainWindow.setWindowTitleButtonVisible(
          this.maximizable,
          this.minimizable,
          this.closable,
        );
      } catch {}
    }
    if (needsTitleBarSync || (buttonsChanged && !this.frameNone && this.titleBarHidden)) {
      this.syncTitleBar();
    }

    if (cmd.minSize !== undefined || cmd.maxSize !== undefined) {
      const scale = resolveScaleFactor(
        readWindowExplicitDisplayId(this.mainWindow),
        resolveLiveWindowUiContext(this.mainWindow, this.ui),
      );
      const limits = buildWindowLimits(cmd, scale, this.defaultLimits);
      if (limits !== undefined) {
        try {
          this.mainWindow.setWindowLimits(limits).catch((): void => {});
        } catch {}
      }
    }

    if (cmd.level !== undefined) {
      const topmost = cmd.level === "floating" || cmd.level === "aboveDock";
      try {
        this.mainWindow.setWindowTopmost(topmost).catch((): void => {});
      } catch {}
    }

    if (cmd.focusable !== undefined) {
      try {
        this.mainWindow.setWindowFocusable(cmd.focusable).catch((): void => {});
      } catch {}
    }

    if (cmd.aspectRatio !== undefined) {
      applyMainAspectRatio(this.mainWindow, cmd.aspectRatio);
    }

    if (cmd.pointerEvents !== undefined && cmd.pointerEvents !== "box-none") {
      try {
        this.mainWindow.setWindowTouchable(cmd.pointerEvents !== "none").catch((): void => {});
      } catch {}
    }

    if (cmd.resizable !== undefined) {
      try {
        this.mainWindow.setResizeByDragEnabled(cmd.resizable).catch((): void => {});
      } catch {}
    }

    if (cmd.movable !== undefined) {
      try {
        this.mainWindow.setWindowTitleMoveEnabled(cmd.movable);
      } catch {}
    }

    if (cmd.shadow !== undefined) {
      try {
        this.mainWindow.setWindowShadowEnabled(cmd.shadow).catch((): void => {});
      } catch {}
    }

    if (cmd.capture !== undefined) {
      try {
        this.mainWindow
          .setWindowPrivacyMode(!cmd.capture)
          .catch((error: Object): void => {
            console.warn(`[NSH] mainWindow setWindowPrivacyMode(${!cmd.capture}) failed: ${String(error)}`);
          });
      } catch {}
    }
  }

  private enqueueMain(task: () => Promise<void>): Promise<void> {
    const next = this.mainQueue
      .then(async (): Promise<void> => {
        if (this.closed) {
          return;
        }
        await task();
      })
      .catch((error: Object): void => {
        console.warn(`[NSH] main window command failed: ${String(error)}`);
      });
    this.mainQueue = next;
    return next;
  }

  revealMainWindow(): void {
    if (this.closed || this.mainParked) {
      return;
    }
    this.cancelTrayMenuMainHideGuard();
    this.enqueueMain(async (): Promise<void> => {
      await this.revealMainWindowAsync();
    });
  }

  private isMainWindowCurrentlyMinimized(): boolean {
    try {
      return this.mainWindow.getWindowStatus() === window.WindowStatusType.MINIMIZE;
    } catch {
      return this.minimized;
    }
  }

  private isMainWindowMinimized(): boolean {
    return this.minimized || this.isMainWindowCurrentlyMinimized();
  }

  notifySubWindowLifecycleChanged(): void {
    if (!this.closed) {
      this.onSubWindowLifecycleChanged?.();
    }
  }

  isMainWindowVisible(): boolean {
    if (this.closed || this.mainParked || this.hiddenByApp || this.hiddenByAbility) {
      return false;
    }
    if (this.isMainWindowMinimized()) {
      return false;
    }
    try {
      return this.mainWindow.isWindowShowing();
    } catch {
      return this.visible;
    }
  }

  hasVisibleSubWindows(): boolean {
    const hosts = Array.from(this.subWindows.values());
    for (let i = 0; i < hosts.length; i++) {
      if (hosts[i].isVisibleNonMinimized()) {
        return true;
      }
    }
    return false;
  }

  hasFocusedSubWindow(): boolean {
    const hosts = Array.from(this.subWindows.values());
    for (let i = 0; i < hosts.length; i++) {
      if (hosts[i].isFocusedVisible()) {
        return true;
      }
    }
    return false;
  }

  getFocusedSubWindowUIContext(): UIContext | undefined {
    const hosts = Array.from(this.subWindows.values());
    for (let i = hosts.length - 1; i >= 0; i--) {
      if (hosts[i].isFocusedVisible()) {
        const ui = hosts[i].uiContext();
        if (ui !== undefined) {
          return ui;
        }
      }
    }
    return undefined;
  }

  private hasAnyVisibleWindow(): boolean {
    if (this.isMainWindowVisible()) {
      return true;
    }
    return this.hasVisibleSubWindows();
  }

  private noteInternalAbilityTransition(durationMs: number = 600): void {
    this.suppressSecondInstanceUntilMs = Math.max(
      this.suppressSecondInstanceUntilMs,
      Date.now() + durationMs,
    );
  }

  shouldSuppressSecondInstance(): boolean {
    return this.suppressMainShowEvents > 0 || Date.now() < this.suppressSecondInstanceUntilMs;
  }

  wasTrayMenuClickedRecently(): boolean {
    return Date.now() - this.lastTrayMenuClickMs < 800;
  }

  private async foregroundMainAbilityInternal(): Promise<boolean> {
    const prevSuppress = this.suppressSecondInstanceUntilMs;
    this.noteInternalAbilityTransition();
    try {
      const info = this.abilityContext.abilityInfo;
      await this.abilityContext.startAbility({
        bundleName: info.bundleName,
        abilityName: info.name,
      });
      this.noteInternalAbilityTransition();
      return true;
    } catch {
      this.suppressSecondInstanceUntilMs = prevSuppress;
      return false;
    }
  }

  private async showAbilityInternal(): Promise<boolean> {
    this.noteInternalAbilityTransition();
    try {
      await this.abilityContext.showAbility();
      this.noteInternalAbilityTransition();
      return true;
    } catch {
      return false;
    }
  }

  private beginTrayMenuMainHideGuard(): void {
    if (this.closed || (!this.hiddenByApp && !this.mainParked)) {
      return;
    }
    const gen = ++this.trayMenuSuppressGen;
    if (!this.trayMenuSuppressed) {
      this.trayMenuSuppressed = true;
      this.suppressMainShowEvents++;
    }
    if (this.trayMenuSuppressTimer !== undefined) {
      clearTimeout(this.trayMenuSuppressTimer);
    }
    this.trayMenuSuppressTimer = setTimeout((): void => {
      this.trayMenuSuppressTimer = undefined;
      this.finishTrayMenuMainHideGuard(gen);
    }, 250);
  }

  private cancelTrayMenuMainHideGuard(): void {
    this.trayMenuSuppressGen++;
    this.lastTrayMenuClickMs = 0;
    if (this.trayMenuSuppressTimer !== undefined) {
      clearTimeout(this.trayMenuSuppressTimer);
      this.trayMenuSuppressTimer = undefined;
    }
    if (this.trayMenuSuppressed) {
      this.trayMenuSuppressed = false;
      this.suppressMainShowEvents = Math.max(0, this.suppressMainShowEvents - 1);
    }
  }

  private finishTrayMenuMainHideGuard(gen: number): void {
    this.enqueueMain(async (): Promise<void> => {
      if (gen !== this.trayMenuSuppressGen) {
        return;
      }
      try {
        await this.traySettled();
        if (gen !== this.trayMenuSuppressGen || this.closed || (!this.hiddenByApp && !this.mainParked)) {
          return;
        }
        if (this.subWindows.size > 0) {
          this.hiddenByAbility = false;
          await this.minimizeMainWindowSettledAsync();
          if (!this.mainParked) {
            this.visible = false;
            this.focused = false;
            this.syncWindowState();
          }
          return;
        }
        if (this.trayIsAdded()) {
          let mainShowing = false;
          try {
            mainShowing = this.mainWindow.isWindowShowing();
          } catch {}
          if (!this.hiddenByAbility || mainShowing) {
            try {
              await this.abilityContext.hideAbility();
              this.hiddenByAbility = true;
              if (!this.trayIsAdded() || this.subWindows.size > 0) {
                await this.transitionAbilityToMinimizedMainAsync();
              }
            } catch {
              await this.minimizeMainWindowSettledAsync();
            }
          }
          if (!this.mainParked) {
            this.visible = false;
            this.focused = false;
            this.syncWindowState();
          }
          return;
        }
        this.hiddenByAbility = false;
        await this.minimizeMainWindowSettledAsync();
        if (!this.mainParked) {
          this.visible = false;
          this.focused = false;
          this.syncWindowState();
        }
      } finally {
        if (gen === this.trayMenuSuppressGen && this.trayMenuSuppressed) {
          this.trayMenuSuppressed = false;
          this.suppressMainShowEvents = Math.max(0, this.suppressMainShowEvents - 1);
        }
      }
    });
  }

  private flushMainWindowActivationWaiters(): void {
    if (this.mainWindowActivationWaiters.length === 0) {
      return;
    }
    const waiters = this.mainWindowActivationWaiters.splice(
      0,
      this.mainWindowActivationWaiters.length,
    );
    for (let i = 0; i < waiters.length; i++) {
      waiters[i]();
    }
  }

  private waitForMainWindowActivation(timeoutMs: number): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      let timerId: number | undefined;
      const done = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timerId !== undefined) {
          clearTimeout(timerId);
          timerId = undefined;
        }
        const idx = this.mainWindowActivationWaiters.indexOf(done);
        if (idx >= 0) {
          this.mainWindowActivationWaiters.splice(idx, 1);
        }
        resolve();
      };
      this.mainWindowActivationWaiters.push(done);
      timerId = setTimeout(done, timeoutMs);
    });
  }

  private async minimizeMainWindowSettledAsync(): Promise<void> {
    if (this.closed || (!this.hiddenByApp && !this.mainParked) || this.hiddenByAbility) {
      return;
    }
    if (!this.isMainWindowCurrentlyMinimized()) {
      try {
        await this.mainWindow.minimize();
      } catch {}
    }
    // SceneBoard can briefly re-raise the parent main window during
    // showAbility / createContainerForNoParentSubWindow; verify once more
    // after a short settle delay while main show events remain suppressed.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
    if (
      !this.closed &&
      (this.hiddenByApp || this.mainParked) &&
      !this.hiddenByAbility &&
      !this.isMainWindowCurrentlyMinimized()
    ) {
      try {
        await this.mainWindow.minimize();
      } catch {}
    }
  }

  private async transitionAbilityToMinimizedMainAsync(
    duringVisible?: () => Promise<void>,
  ): Promise<void> {
    const wasHiddenByAbility = this.hiddenByAbility;
    this.hiddenByAbility = false;
    // Temporarily reveal the Ability without emitting a spurious show/reopen,
    // wait for SceneBoard's foreground activation, run any foreground-only
    // work (such as removeFromStatusBar), then minimize the main window so
    // the subsequent minimize() is not overridden by showAbility().
    this.suppressMainShowEvents++;
    try {
      const activated = this.waitForMainWindowActivation(400);
      let showOk = false;
      if (wasHiddenByAbility) {
        showOk = await this.showAbilityInternal();
      }
      if (duringVisible !== undefined && this.isMainWindowCurrentlyMinimized()) {
        try {
          await this.mainWindow.restore();
          showOk = true;
        } catch {
          try {
            await this.mainWindow.recover();
            showOk = true;
          } catch {}
        }
        try {
          await this.mainWindow.showWindow();
          showOk = true;
        } catch {}
      }
      if (showOk && !this.closed) {
        await activated;
        if (duringVisible !== undefined) {
          await duringVisible();
        }
        if (!this.closed && (this.hiddenByApp || this.mainParked)) {
          await this.minimizeMainWindowSettledAsync();
        }
      } else {
        this.flushMainWindowActivationWaiters();
        if (duringVisible !== undefined) {
          await duringVisible();
        }
      }
      if (!this.closed && !this.mainParked && this.hiddenByApp) {
        this.visible = false;
        this.focused = false;
        this.syncWindowState();
      }
    } finally {
      this.noteInternalAbilityTransition();
      this.suppressMainShowEvents--;
    }
  }

  async runWithAbilityVisibleForSubWindow(work: () => Promise<void>): Promise<void> {
    if (this.closed) {
      return;
    }
    let keepMainHidden = false;
    let showedAbility = false;
    let activationWait: Promise<void> | undefined = undefined;
    await this.enqueueMain(async (): Promise<void> => {
      await this.traySettled();
      if (this.closed) {
        return;
      }
      keepMainHidden = this.hiddenByApp || this.mainParked;
      if (keepMainHidden) {
        this.suppressMainShowEvents++;
      }
      if (this.hiddenByAbility) {
        this.hiddenByAbility = false;
        showedAbility = true;
        activationWait = this.waitForMainWindowActivation(400);
        const showOk = await this.showAbilityInternal();
        if (!showOk) {
          this.flushMainWindowActivationWaiters();
          activationWait = undefined;
        }
      }
    });
    try {
      await work();
    } finally {
      if (keepMainHidden) {
        await this.enqueueMain(async (): Promise<void> => {
          try {
            if (!this.closed && (this.hiddenByApp || this.mainParked) && !this.hiddenByAbility) {
              if (activationWait !== undefined) {
                await activationWait;
              }
              await this.minimizeMainWindowSettledAsync();
              if (!this.mainParked) {
                this.visible = false;
                this.focused = false;
                this.syncWindowState();
              }
            }
          } finally {
            if (showedAbility) {
              this.noteInternalAbilityTransition();
            }
            this.suppressMainShowEvents--;
          }
        });
      }
    }
  }

  private async hideMainWindowAsync(): Promise<void> {
    await this.traySettled();
    if (this.closed || this.mainParked) {
      return;
    }
    this.hiddenByApp = true;
    this.hiddenByAbility = false;
    this.closePopupMenuOnly();
    this.closeMenuBarDropdown(false);
    if (this.subWindows.size === 0 && this.trayIsAdded()) {
      try {
        await this.abilityContext.hideAbility();
        this.hiddenByAbility = true;
        if (!this.trayIsAdded() || this.subWindows.size > 0) {
          await this.transitionAbilityToMinimizedMainAsync();
        }
        this.visible = false;
        this.focused = false;
        this.syncWindowState();
        return;
      } catch {}
    }
    try {
      await this.mainWindow.minimize();
    } catch {}
    this.visible = false;
    this.focused = false;
    this.syncWindowState();
  }

  private async revealMainWindowAsync(): Promise<void> {
    await this.traySettled();
    if (this.closed || this.mainParked) {
      return;
    }
    const wasHiddenByAbility = this.hiddenByAbility;
    const wasMinimized = this.isMainWindowMinimized();
    this.hiddenByApp = false;
    this.hiddenByAbility = false;
    if (wasHiddenByAbility) {
      await this.showAbilityInternal();
    }
    if (wasMinimized || this.isMainWindowMinimized()) {
      let restored = false;
      try {
        await this.mainWindow.restore();
        restored = true;
      } catch {
        try {
          await this.mainWindow.recover();
          restored = true;
        } catch {}
      }
      if (!restored || this.isMainWindowCurrentlyMinimized()) {
        if (this.trayIsAdded()) {
          await this.showAbilityInternal();
        }
        if (this.isMainWindowCurrentlyMinimized()) {
          const activated = this.waitForMainWindowActivation(400);
          const started = await this.foregroundMainAbilityInternal();
          if (started && !this.closed) {
            await activated;
          } else {
            this.flushMainWindowActivationWaiters();
          }
        }
        if (this.isMainWindowCurrentlyMinimized()) {
          try {
            await this.mainWindow.restore();
          } catch {
            try {
              await this.mainWindow.recover();
            } catch {}
          }
        }
      }
    }
    try {
      await this.mainWindow.showWindow();
    } catch {}
    try {
      this.visible = this.mainWindow.isWindowShowing();
      this.focused = this.mainWindow.isFocused();
    } catch {}
    try {
      this.applyWindowStatus(this.mainWindow.getWindowStatus());
    } catch {}
    this.syncWindowState();
  }

  private applyRequest(cmd: WireCommand): void {
    if (cmd.action === "setBounds") {
      this.pendingMainBounds = cmd;
      if (this.flushingMainBounds) {
        return;
      }
      this.flushingMainBounds = true;
      this.enqueueMain(async (): Promise<void> => {
        try {
          while (!this.closed && this.pendingMainBounds !== undefined) {
            const next = this.pendingMainBounds;
            this.pendingMainBounds = undefined;
            await this.applyBoundsAsync(
              next.x,
              next.y,
              next.width,
              next.height,
              next.display,
            );
          }
        } finally {
          this.flushingMainBounds = false;
        }
      });
      return;
    }
    switch (cmd.action) {
      case "show":
      case "focus":
      case "restore":
        this.cancelTrayMenuMainHideGuard();
        this.enqueueMain(async (): Promise<void> => {
          await this.revealMainWindowAsync();
        });
        break;
      case "hide":
        this.enqueueMain(async (): Promise<void> => {
          await this.hideMainWindowAsync();
        });
        break;
      case "minimize":
        this.enqueueMain(async (): Promise<void> => {
          this.hiddenByApp = false;
          this.hiddenByAbility = false;
          try {
            await this.mainWindow.minimize();
          } catch {}
          try {
            this.visible = this.mainWindow.isWindowShowing();
            this.focused = this.mainWindow.isFocused();
          } catch {}
          try {
            this.applyWindowStatus(this.mainWindow.getWindowStatus());
          } catch {}
          this.syncWindowState();
        });
        break;
      case "close":
        this.parkMainWindow(this.subWindows.size > 0);
        break;
      case "setMode":
        this.enqueueMain(async (): Promise<void> => {
          await this.setModeAsync(cmd.mode ?? "normal");
        });
        break;
      case "setContentSize":
        this.enqueueMain(async (): Promise<void> => {
          await this.applyContentSizeAsync(cmd.width, cmd.height);
        });
        break;
      case "setPlacement":
        this.enqueueMain(async (): Promise<void> => {
          await this.applyBoundsAsync(cmd.x, cmd.y, cmd.width, cmd.height, cmd.display);
          if (cmd.mode !== undefined && (cmd.mode !== "normal" || this.mode !== "normal")) {
            await this.setModeAsync(cmd.mode);
          }
        });
        break;
      case "center":
        this.enqueueMain(async (): Promise<void> => {
          await this.centerWindow(cmd.display);
        });
        break;
      case "requestAttention":
        // HarmonyOS public API 26 exposes no non-activating taskbar-flash or
        // dock-bounce API; RequestAttention must never restore, raise, or steal focus.
        break;
    }
  }

  private parkMainWindow(hasOpenSubWindows: boolean): void {
    this.mainParked = true;
    this.reopenEmittedWhileParked = false;
    this.hiddenByApp = false;
    this.hiddenByAbility = false;
    this.closePopupMenuOnly();
    this.closeMenuBarDropdown(false);
    this.frameNone = false;
    this.titleBarHidden = false;
    this.requestedTitleBarHeight = undefined;
    this.maximizable = true;
    this.minimizable = true;
    this.closable = true;
    this.transparent = false;
    this.backdrop = "none";
    this.lastWindowStateJson = "";
    this.lastTitleBarJson = "";
    this.enqueueMain(async (): Promise<void> => {
      await this.traySettled();
      if (!this.mainParked || this.closed) {
        return;
      }
      try {
        await this.mainWindow.setWindowTitle("");
      } catch {}
      applyMainAspectRatio(this.mainWindow, null);
      try {
        this.mainWindow.setWindowDecorVisible(true);
      } catch {}
      try {
        this.mainWindow.setWindowTitleButtonVisible(true, true, true);
      } catch {}
      if (this.backgroundOverridden) {
        this.backgroundOverridden = false;
        this.applyOpaqueBackground();
      }
      if (!hasOpenSubWindows && this.subWindows.size === 0 && this.trayIsAdded()) {
        try {
          await this.abilityContext.hideAbility();
          this.hiddenByAbility = true;
          if (!this.trayIsAdded() || this.subWindows.size > 0) {
            await this.transitionAbilityToMinimizedMainAsync();
          }
          return;
        } catch {}
      }
      try {
        await this.mainWindow.minimize();
      } catch {}
    });
  }

  private unparkMainWindow(): void {
    const wasParked = this.mainParked;
    this.cancelTrayMenuMainHideGuard();
    this.mainParked = false;
    this.reopenEmittedWhileParked = false;
    this.hiddenByApp = false;
    this.hiddenByAbility = false;
    this.lastWindowStateJson = "";
    this.lastTitleBarJson = "";
    if (!wasParked) {
      return;
    }
    this.enqueueMain(async (): Promise<void> => {
      await this.traySettled();
      if (this.mainParked || this.closed) {
        return;
      }
      await this.showAbilityInternal();
      if (this.isMainWindowMinimized()) {
        try {
          await this.mainWindow.restore();
        } catch {
          try {
            await this.mainWindow.recover();
          } catch {}
        }
      }
      try {
        await this.mainWindow.showWindow();
      } catch {}
      try {
        this.visible = this.mainWindow.isWindowShowing();
        this.focused = this.mainWindow.isFocused();
      } catch {}
      try {
        this.applyWindowStatus(this.mainWindow.getWindowStatus());
      } catch {}
      this.syncWindowState();
    });
  }

  private async setModeAsync(mode: string): Promise<void> {
    try {
      await setWindowModeHelper(this.mainWindow, mode);
      this.syncWindowState();
    } catch {}
  }

  private toggleMaximize(): void {
    const next =
      this.mode === "maximized" || this.mode === "fullScreen" ? "normal" : "maximized";
    this.enqueueMain(async (): Promise<void> => {
      await this.setModeAsync(next);
    });
  }

  private async applyBoundsAsync(
    x?: number,
    y?: number,
    width?: number,
    height?: number,
    displayHex?: string,
  ): Promise<void> {
    try {
      await applyWindowBoundsHelper(
        this.mainWindow,
        this.ui,
        this.mode,
        x,
        y,
        width,
        height,
        displayHex,
      );
      this.syncWindowState();
    } catch {}
  }

  private menuBarInsetPx(scale: number): number {
    return this.menuBarNode !== undefined && this.menuBarState.items.length > 0
      ? Math.round(32 * scale)
      : 0;
  }

  private async applyContentSizeAsync(width?: number, height?: number): Promise<void> {
    try {
      if (inFlightTopologyRefresh !== undefined) {
        await inFlightTopologyRefresh;
      }
      if (this.closed) {
        return;
      }
      if (this.mode !== "normal") {
        try {
          await this.mainWindow.recover();
        } catch {}
      }
      const props = this.mainWindow.getWindowProperties();
      const rect = props.windowRect;
      const drawable = props.drawableRect;
      const scale = resolveScaleFactor(
        props.displayId,
        resolveLiveWindowUiContext(this.mainWindow, this.ui),
      );
      const chromeW = drawable.width > 0 ? Math.max(0, rect.width - drawable.width) : 0;
      const chromeH =
        (this.titleBarHidden || this.frameNone
          ? 0
          : drawable.height > 0
            ? Math.max(0, rect.height - drawable.height)
            : 0) + this.menuBarInsetPx(scale);
      const targetW =
        width !== undefined ? Math.max(1, Math.round(width * scale) + chromeW) : rect.width;
      const targetH =
        height !== undefined ? Math.max(1, Math.round(height * scale) + chromeH) : rect.height;
      if (Math.abs(targetW - rect.width) <= 1 && Math.abs(targetH - rect.height) <= 1) {
        return;
      }
      await this.mainWindow.resize(targetW, targetH);
      if (!this.closed) {
        this.syncWindowState();
      }
    } catch {}
  }

  private computeMainTargetSizePx(
    cmd: WireCommand,
    props: window.WindowProperties,
    scale: number,
    curScale: number,
  ): [number, number] {
    const rect = props.windowRect;
    const drawable = props.drawableRect;
    const ratio = curScale > 0 ? scale / curScale : 1.0;
    const chromeW =
      cmd.contentSized && drawable.width > 0
        ? Math.max(0, Math.round((rect.width - drawable.width) * ratio))
        : 0;
    const chromeH =
      (cmd.contentSized &&
      !this.titleBarHidden &&
      !this.frameNone &&
      cmd.titleBarHidden !== true &&
      drawable.height > 0
        ? Math.max(0, Math.round((rect.height - drawable.height) * ratio))
        : 0) + (cmd.contentSized ? this.menuBarInsetPx(scale) : 0);
    return [
      cmd.width !== undefined ? Math.max(1, Math.round(cmd.width * scale) + chromeW) : rect.width,
      cmd.height !== undefined ? Math.max(1, Math.round(cmd.height * scale) + chromeH) : rect.height,
    ];
  }

  private async applyMainWindowLaunchAsync(cmd: WireCommand): Promise<void> {
    if (this.closed) { return; }
    try {
      const isAt = cmd.position === "at" && cmd.x !== undefined && cmd.y !== undefined;
      const isCenteredOrDisplay =
        !isAt &&
        (cmd.position === "center" ||
          cmd.position === "parentCenter" ||
          (cmd.display !== undefined && cmd.display.length > 0));
      const winUi = resolveLiveWindowUiContext(this.mainWindow, this.ui);
      let effectiveDisplayHex: string | undefined = cmd.display;
      let targetScreen: display.Display | undefined = undefined;
      if (isCenteredOrDisplay) {
        try {
          targetScreen = await resolveTargetDisplay(effectiveDisplayHex, readWindowExplicitDisplayId(this.mainWindow));
        } catch (err) {
          if (effectiveDisplayHex !== undefined && effectiveDisplayHex.length > 0) {
            effectiveDisplayHex = undefined;
            targetScreen = await resolveTargetDisplay(undefined, readWindowExplicitDisplayId(this.mainWindow));
          } else {
            throw err instanceof Error ? err : new Error(String(err));
          }
        }
      } else if (isAt && effectiveDisplayHex !== undefined && effectiveDisplayHex.length > 0) {
        try {
          targetScreen = await resolveTargetDisplay(effectiveDisplayHex);
        } catch {
          effectiveDisplayHex = undefined;
        }
      }
      const area = isCenteredOrDisplay && targetScreen !== undefined
        ? await displayAvailableRectPx(targetScreen)
        : undefined;
      const layouts = isCenteredOrDisplay ? cachedLogicalDisplayLayouts : await ensureDisplayLayouts();
      if (this.closed) { return; }

      const props = this.mainWindow.getWindowProperties();
      const rect = props.windowRect;
      const curDisplayId = normalizeExplicitDisplayId(props.displayId);
      const curLookup = resolveDisplaySync(curDisplayId);
      const curScale = resolveWindowScaleFactor(curLookup.screen, curLookup.layout, winUi);

      let targetScale = curScale;
      let movePt: Point2D | undefined = undefined;
      if (isCenteredOrDisplay && targetScreen !== undefined && area !== undefined) {
        targetScale = resolveWindowScaleFactor(targetScreen, findCachedDisplayLayout(targetScreen.id), winUi);
      } else if (isAt && cmd.x !== undefined && cmd.y !== undefined) {
        const mapped = logicalToGlobalPxFromLayouts(layouts, cmd.x, cmd.y, effectiveDisplayHex, curDisplayId, winUi);
        targetScreen = targetScreen ?? mapped.screen ?? curLookup.screen;
        targetScale = mapped.scale;
        movePt = { x: Math.round(mapped.gx), y: Math.round(mapped.gy) };
      }
      const sized = this.computeMainTargetSizePx(cmd, props, targetScale, curScale);
      if (area !== undefined) {
        movePt = centerPointInArea(sized[0], sized[1], area);
      }

      let placed = true;
      if (movePt !== undefined) {
        const crossDisplay =
          targetScreen !== undefined && (curDisplayId === undefined || targetScreen.id !== curDisplayId);
        try {
          await moveWindowToGlobalPx(this.mainWindow, movePt.x, movePt.y, targetScreen);
          if (crossDisplay && targetScreen !== undefined) {
            placed = readWindowExplicitDisplayId(this.mainWindow) === targetScreen.id;
          }
        } catch {
          if (crossDisplay) { placed = false; }
        }
        if (this.closed) { return; }
      }
      if (
        placed &&
        (cmd.width !== undefined || cmd.height !== undefined) &&
        (Math.abs(sized[0] - rect.width) > 1 || Math.abs(sized[1] - rect.height) > 1)
      ) {
        try { await this.mainWindow.resize(sized[0], sized[1]); } catch {}
      }
    } catch {}
    if (this.closed) { return; }
    if (cmd.mode && cmd.mode !== "normal") {
      try { await this.setModeAsync(cmd.mode); } catch {}
    }
    if (cmd.visible === false) {
      try { await this.hideMainWindowAsync(); } catch {}
      return;
    }
    try { this.syncWindowState(); } catch {}
  }

  private async centerWindow(
    displayHex?: string, overrideW?: number, overrideH?: number, propagateErrors: boolean = false,
  ): Promise<void> {
    if (this.closed) { return; }
    try {
      const screen = await resolveTargetDisplay(displayHex, readWindowExplicitDisplayId(this.mainWindow));
      const area = await displayAvailableRectPx(screen);
      if (this.closed) { return; }
      const rect = this.mainWindow.getWindowProperties().windowRect;
      const target = centerPointInArea(overrideW ?? rect.width, overrideH ?? rect.height, area);
      await moveWindowToGlobalPx(this.mainWindow, target.x, target.y, screen);
      if (!this.closed) { this.syncWindowState(); }
    } catch (err) {
      if (propagateErrors) { throw err instanceof Error ? err : new Error(String(err)); }
    }
  }

  private syncTitleBar(): void {
    if (this.frameNone || !this.titleBarHidden) {
      return;
    }
    try {
      const rect = this.mainWindow.getTitleButtonRect();
      this.reportTitleBar(rect);
    } catch {
      let height = this.requestedTitleBarHeight ?? 0;
      try {
        const decor = this.mainWindow.getWindowDecorHeight();
        if (decor > 0) {
          height = Math.max(height, decor);
        }
      } catch {}
      this.emitTitleBar({
        top: height,
        right: 0,
        bottom: 0,
        left: 0,
      });
    }
  }

  private reportTitleBar(rect: window.TitleButtonRect): void {
    let height = this.requestedTitleBarHeight ?? 0;
    try {
      const decor = this.mainWindow.getWindowDecorHeight();
      if (decor > 0) {
        height = Math.max(height, decor);
      }
    } catch {}
    const top = Math.max(height, rect.top + rect.height);
    const right = Math.max(0, rect.right + rect.width);
    this.emitTitleBar({ top, right, bottom: 0, left: 0 });
  }

  private emitTitleBar(payload: WireTitleBarPayload): void {
    if (this.closed) {
      return;
    }
    const json = JSON.stringify(payload);
    if (json !== this.lastTitleBarJson) {
      this.lastTitleBarJson = json;
      this.emit("title-bar", json);
    }
  }

  private syncWindowState(): void {
    if (this.closed || this.mainParked) {
      return;
    }
    try {
      const m = readWindowLogicalBounds(this.mainWindow, this.ui);
      if (
        this.mode === "normal" &&
        !this.minimized &&
        !this.hiddenByApp &&
        m.bounds.width > 0 &&
        m.bounds.height > 0
      ) {
        this.normalBounds = m.bounds;
      }
      const payload: WireWindowStatePayload = {
        mode: this.mode,
        minimized: this.minimized && !this.hiddenByApp,
        visible: this.visible && !this.minimized && !this.hiddenByApp,
        focused: this.focused && this.visible && !this.minimized && !this.hiddenByApp,
        bounds: m.bounds,
        contentBounds: m.contentBounds,
        normalBounds: this.normalBounds ?? m.bounds,
        displayName: m.displayName,
        scaleFactor: m.scale,
      };
      const json = JSON.stringify(payload);
      if (json !== this.lastWindowStateJson) {
        this.lastWindowStateJson = json;
        this.emit("window-state", json);
      }
    } catch {}
  }

  private openMenuBarByIndex(index: number): boolean {
    if (this.closed || index < 0 || index >= this.menuBarState.items.length) {
      return true;
    }
    const item = this.menuBarState.items[index];
    if (item.kind === "separator" || item.enabled === false) {
      return true;
    }
    if (item.kind === "submenu") {
      if ((item.items?.length ?? 0) === 0) {
        return true;
      }
      const anchorId = `nsh-menubar-item-${index}`;
      try {
        if (this.ui.getFrameNodeById(anchorId) === null) {
          return false;
        }
      } catch {
        return false;
      }
      this.openMenuBarDropdown(index, anchorId, item.items ?? []);
      return true;
    }
    this.selectMenuItem(0, item.id ?? 0, item.role);
    return true;
  }

  private openMenuBarWhenReady(index: number, revision: number, retries: number): void {
    if (this.closed || this.menuBarState.revision !== revision) {
      return;
    }
    if (this.openMenuBarByIndex(index) || retries <= 0) {
      return;
    }
    setTimeout((): void => {
      this.openMenuBarWhenReady(index, revision, retries - 1);
    }, 16);
  }

  private updateMenuBar(
    visible: boolean,
    targetId: number | undefined,
    items: WireMenuItem[],
    openIndex?: number,
  ): void {
    if (!visible || items.length === 0 || targetId === undefined) {
      if (targetId === undefined) {
        this.removeMenuBar();
      } else {
        this.closeMenuBarDropdown(false);
        this.menuBarState.items = [];
        this.menuBarState.revision++;
      }
      return;
    }
    this.menuBarState.colorMode = this.colorMode;
    this.menuBarState.items = items;
    this.menuBarState.revision++;
    const scheduleOpen = (): void => {
      if (openIndex === undefined) {
        return;
      }
      this.openMenuBarWhenReady(openIndex, this.menuBarState.revision, 3);
    };
    if (this.menuBarNode !== undefined && this.menuBarTargetId === targetId) {
      scheduleOpen();
      return;
    }
    this.removeMenuBar();
    if (this.attachNativeNodeCb === undefined) {
      return;
    }
    const node = new BuilderNode<[MenuBarContentParams]>(this.ui);
    try {
      node.build(
        wrapBuilder(desktopMenuBarBuilder),
        {
          owner: this,
          state: this.menuBarState,
        },
        { nestingBuilderSupported: true },
      );
      const accepted = this.attachNativeNodeCb(targetId, node.getFrameNode());
      if (!accepted || this.closed) {
        this.retireNativeNodeCb?.(targetId);
        try {
          node.dispose();
        } catch {}
        return;
      }
      this.menuBarNode = node;
      this.menuBarTargetId = targetId;
      scheduleOpen();
    } catch (error) {
      console.warn(`[NSH] desktop menu bar mount failed: ${String(error)}`);
      try {
        node.dispose();
      } catch {}
    }
  }

  private removeMenuBar(): void {
    this.closeMenuBarDropdown(false);
    const node = this.menuBarNode;
    const targetId = this.menuBarTargetId;
    this.menuBarNode = undefined;
    this.menuBarTargetId = undefined;
    this.menuBarState.items = [];
    if (node === undefined) {
      return;
    }
    if (targetId !== undefined) {
      this.retireNativeNodeCb?.(targetId);
    }
    try {
      node.dispose();
    } catch {}
  }

  private openPopupMenu(
    windowId: number | undefined,
    generation: number,
    x: number | undefined,
    y: number | undefined,
    items: WireMenuItem[],
  ): void {
    this.closePopupMenuOnly();
    if (items.length === 0) {
      this.emit("menu-close", JSON.stringify({ generation }));
      return;
    }
    const sub = windowId !== undefined ? this.subWindows.get(windowId) : undefined;
    const targetUi = sub?.uiContext() ?? this.ui;
    const winW = sub ? sub.widthVp() : this.windowWidthVp();
    const winH = sub ? sub.heightVp() : this.windowHeightVp();
    const centered = x === undefined || y === undefined;
    const posX = Math.max(0, x ?? winW / 2);
    const posY = Math.max(0, y ?? winH / 2);
    const anchorId = `nsh-desktop-popup-${generation}`;
    this.popupGeneration = generation;

    let lease: PopupMenuLease | undefined = undefined;
    const anchorContent = new ComponentContent<PopupMenuAnchorParams>(
      targetUi,
      wrapBuilder(desktopPopupAnchorBuilder),
      {
        anchorId,
        x: posX,
        y: posY,
        onReady: (uniqueId: number): void => {
          if (lease !== undefined) {
            this.presentPopupMenu(lease, uniqueId, items, sub === undefined, centered);
          }
        },
      },
    );
    lease = {
      windowId,
      generation,
      ui: targetUi,
      anchorContent,
      opening: Promise.resolve(),
      retired: false,
      disappeared: false,
      settled: false,
    };
    this.popupLease = lease;
    this.syncDesktopMenuOpen();
    try {
      targetUi.getOverlayManager().addComponentContent(anchorContent);
    } catch (error) {
      console.error(`[NSH] desktop popup menu anchor failed: ${String(error)}`);
      if (this.popupLease === lease) {
        this.popupLease = undefined;
        this.syncDesktopMenuOpen();
      }
      lease.retired = true;
      lease.disappeared = true;
      lease.settled = true;
      try {
        anchorContent.dispose();
      } catch {}
      this.emit("menu-close", JSON.stringify({ generation }));
    }
  }

  private presentPopupMenu(
    lease: PopupMenuLease,
    anchorUniqueId: number,
    items: WireMenuItem[],
    allowSubWindow: boolean,
    centered: boolean,
  ): void {
    if (this.closed || lease.retired || this.popupLease !== lease) {
      return;
    }
    const menuContent = new ComponentContent<PopupMenuContentParams>(
      lease.ui,
      wrapBuilder(desktopPopupMenuBuilder),
      {
        owner: this,
        generation: lease.generation,
        items,
        colorMode: this.colorMode,
      },
      { nestingBuilderSupported: true },
    );
    lease.menuContent = menuContent;
    const options: MenuOptions = {
      placement: centered ? Placement.Bottom : Placement.BottomLeft,
      showInSubWindow: allowSubWindow,
      backgroundBlurStyle: BlurStyle.COMPONENT_ULTRA_THICK,
      backgroundBlurStyleOptions: { colorMode: this.colorMode },
      onDisappear: (): void => {
        lease.disappeared = true;
        this.onPopupMenuDisappeared(lease);
      },
    };
    try {
      lease.opening = lease.ui
        .getPromptAction()
        .openMenu(menuContent, { id: anchorUniqueId }, options);
      lease.opening.catch((error: Error): void => {
        lease.disappeared = true;
        console.error(`[NSH] desktop popup menu failed: ${String(error)}`);
        this.onPopupMenuDisappeared(lease);
      });
    } catch (error) {
      lease.disappeared = true;
      console.error(`[NSH] desktop popup menu failed: ${String(error)}`);
      this.onPopupMenuDisappeared(lease);
    }
  }

  private syncDesktopMenuOpen(): void {
    const open =
      !this.closed &&
      (this.popupLease !== undefined ||
        this.menuBarDropdown !== undefined ||
        this.retiringMenuCount > 0);
    if (open === this.menuOpenReported) {
      return;
    }
    this.menuOpenReported = open;
    adjustDesktopMenuOpen(open ? 1 : -1);
  }

  private onPopupMenuDisappeared(lease: PopupMenuLease): void {
    const shouldEmitClose = !this.closed && !lease.settled;
    lease.settled = true;
    this.retirePopupLease(lease);
    if (this.popupLease === lease) {
      this.popupLease = undefined;
      this.syncDesktopMenuOpen();
    }
    if (shouldEmitClose) {
      this.emit("menu-close", JSON.stringify({ generation: lease.generation }));
    }
  }

  private closePopupMenuOnly(): void {
    const lease = this.popupLease;
    if (lease === undefined) {
      return;
    }
    lease.settled = true;
    this.retirePopupLease(lease);
    this.popupLease = undefined;
    this.syncDesktopMenuOpen();
  }

  private retirePopupLease(lease: PopupMenuLease): void {
    if (lease.retired) {
      return;
    }
    lease.retired = true;
    const removeAnchor = (): void => {
      try {
        lease.ui.getOverlayManager().removeComponentContent(lease.anchorContent);
      } catch {}
      try {
        lease.anchorContent.dispose();
      } catch {}
    };
    const menuContent = lease.menuContent;
    if (menuContent === undefined) {
      removeAnchor();
      return;
    }
    this.retiringMenuCount += 1;
    this.popupMenus.retire(
      lease,
      lease.opening,
      (): Promise<void> =>
        lease.disappeared
          ? Promise.resolve()
          : lease.ui
              .getPromptAction()
              .closeMenu(menuContent)
              .catch((): void => {}),
      (): void => {
        try {
          menuContent.dispose();
        } catch {}
        removeAnchor();
        this.retiringMenuCount = Math.max(0, this.retiringMenuCount - 1);
        this.syncDesktopMenuOpen();
      },
    );
  }
}
