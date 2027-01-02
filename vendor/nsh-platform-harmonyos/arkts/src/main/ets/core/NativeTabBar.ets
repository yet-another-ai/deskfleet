import { common2D, drawing } from "@kit.ArkGraphics2D";
import { resourceManager } from "@kit.LocalizationKit";
import { BuilderNode, FrameNode } from "@ohos.arkui.node";
import { UIContext } from "@ohos.arkui.UIContext";
import image from "@ohos.multimedia.image";

export interface TabSvgIcon {
  width: number;
  height: number;
  pixels: Uint8Array;
}

export interface TabBarContext {
  readonly name: string;
  size(width: number, height: number): void;
  valueChanged(value: ESObject): void;
  change(index: number): void;
  height(height: number): void;
  emit?(name: string, data: ESObject): void;
  rasterizeSvg?(markup: string, maxPx: number): TabSvgIcon | null;
}

interface TabItemWire {
  title?: string;
  icon?: string;
  svg?: string;
  selectedIcon?: string;
  selectedSvg?: string;
  badge?: string;
}

interface TabItem {
  title: string;
  icon?: string;
  svg?: string;
  svgPixelMap?: image.PixelMap;
  selectedIcon?: string;
  selectedSvg?: string;
  selectedSvgPixelMap?: image.PixelMap;
  badge?: string;
}

interface TabProperty {
  name: string;
  value: ESObject;
  removed: boolean;
}

const NAMED_CSS_COLORS: Map<string, number> = new Map<string, number>([
  ["red", 0xffff0000],
  ["green", 0xff008000],
  ["blue", 0xff0000ff],
  ["white", 0xffffffff],
  ["black", 0xff000000],
  ["orange", 0xffffa500],
  ["yellow", 0xffffff00],
  ["purple", 0xff800080],
  ["pink", 0xffffc0cb],
  ["cyan", 0xff00ffff],
  ["gray", 0xff808080],
  ["grey", 0xff808080],
  ["transparent", 0x00000000],
]);

const COLOR_FILTER_CACHE: Map<number, drawing.ColorFilter> = new Map();

function clampByte(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(255, Math.round(value)));
}

function parseRgbChannel(token: string): number | undefined {
  const trimmed = token.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.endsWith("%")) {
    const pct = Number.parseFloat(trimmed.slice(0, -1));
    if (!Number.isFinite(pct)) {
      return undefined;
    }
    return clampByte((pct / 100.0) * 255.0);
  }
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) ? clampByte(num) : undefined;
}

function parseAlphaChannel(token: string): number | undefined {
  const trimmed = token.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.endsWith("%")) {
    const pct = Number.parseFloat(trimmed.slice(0, -1));
    if (!Number.isFinite(pct)) {
      return undefined;
    }
    return clampByte((pct / 100.0) * 255.0);
  }
  const num = Number.parseFloat(trimmed);
  if (!Number.isFinite(num)) {
    return undefined;
  }
  return num <= 1.0 ? clampByte(num * 255.0) : clampByte(num);
}

function parseCssColorArgb(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return undefined;
  }
  const named = NAMED_CSS_COLORS.get(trimmed);
  if (named !== undefined) {
    return named >>> 0;
  }
  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) {
      return undefined;
    }
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0] + hex[0], 16);
      const g = Number.parseInt(hex[1] + hex[1], 16);
      const b = Number.parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) : 0xff;
      return (((a & 0xff) << 24) | ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff)) >>> 0;
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 0xff;
      return (((a & 0xff) << 24) | ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff)) >>> 0;
    }
    return undefined;
  }
  const fnMatch = /^rgba?\(\s*([^)]+)\s*\)$/.exec(trimmed);
  if (fnMatch) {
    const body = fnMatch[1];
    let channels: string[];
    let alphaPart: string | undefined = undefined;
    if (body.includes(",")) {
      channels = body.split(",").map((part: string): string => part.trim());
      if (channels.length === 4) {
        alphaPart = channels[3];
        channels = channels.slice(0, 3);
      }
    } else {
      const slashIdx = body.indexOf("/");
      const rgbStr = slashIdx >= 0 ? body.slice(0, slashIdx).trim() : body;
      alphaPart = slashIdx >= 0 ? body.slice(slashIdx + 1).trim() : undefined;
      channels = rgbStr.split(/\s+/).filter((part: string): boolean => part.length > 0);
    }
    if (channels.length !== 3) {
      return undefined;
    }
    const r = parseRgbChannel(channels[0]);
    const g = parseRgbChannel(channels[1]);
    const b = parseRgbChannel(channels[2]);
    const a = alphaPart !== undefined ? parseAlphaChannel(alphaPart) : 0xff;
    if (r === undefined || g === undefined || b === undefined || a === undefined) {
      return undefined;
    }
    return (((a & 0xff) << 24) | ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff)) >>> 0;
  }
  return undefined;
}

function argbToCommon2DColor(argb: number): common2D.Color {
  const normalized = argb >>> 0;
  return {
    alpha: (normalized >>> 24) & 0xff,
    red: (normalized >>> 16) & 0xff,
    green: (normalized >>> 8) & 0xff,
    blue: normalized & 0xff,
  };
}

export function colorFilterForArgb(argb: number): drawing.ColorFilter {
  const key = argb >>> 0;
  const cached = COLOR_FILTER_CACHE.get(key);
  if (cached !== undefined) {
    return cached;
  }
  if (COLOR_FILTER_CACHE.size >= 64) {
    COLOR_FILTER_CACHE.clear();
  }
  const filter = drawing.ColorFilter.createBlendModeColorFilter(
    argbToCommon2DColor(key),
    drawing.BlendMode.SRC_IN,
  );
  COLOR_FILTER_CACHE.set(key, filter);
  return filter;
}

export function resolveSystemThemeColor(
  ui: UIContext,
  colorMode: ThemeColorMode,
  res: Resource,
  fallbackLight: number,
  fallbackDark: number,
): number {
  const resMgr = ui.getHostContext()?.resourceManager;
  let isDark = colorMode === ThemeColorMode.DARK;
  if (!isDark && colorMode === ThemeColorMode.SYSTEM && resMgr !== undefined) {
    try {
      isDark = resMgr.getConfigurationSync().colorMode === resourceManager.ColorMode.DARK;
    } catch {}
  }
  if (resMgr !== undefined) {
    try {
      let targetMgr: resourceManager.ResourceManager = resMgr;
      if (colorMode === ThemeColorMode.DARK || colorMode === ThemeColorMode.LIGHT) {
        const config = resMgr.getConfigurationSync();
        config.colorMode =
          colorMode === ThemeColorMode.DARK
            ? resourceManager.ColorMode.DARK
            : resourceManager.ColorMode.LIGHT;
        targetMgr = resMgr.getOverrideResourceManager(config);
      }
      return targetMgr.getColorSync(res.id) >>> 0;
    } catch {}
  }
  return (isDark ? fallbackDark : fallbackLight) >>> 0;
}

export function rasterizeSvgPixelMap(
  context: TabBarContext,
  markup: string,
  maxPx: number,
  cache: Map<string, image.PixelMap | null>,
): image.PixelMap | undefined {
  const existing = cache.get(markup);
  if (existing !== undefined) {
    return existing ?? undefined;
  }
  if (!context.rasterizeSvg) {
    cache.set(markup, null);
    return undefined;
  }
  try {
    const raster = context.rasterizeSvg(markup, maxPx);
    if (!raster || raster.width <= 0 || raster.height <= 0 || raster.pixels.byteLength === 0) {
      cache.set(markup, null);
      return undefined;
    }
    const buffer = raster.pixels.buffer.slice(
      raster.pixels.byteOffset,
      raster.pixels.byteOffset + raster.pixels.byteLength,
    );
    const opts: image.InitializationOptions = {
      size: { width: raster.width, height: raster.height },
      srcPixelFormat: image.PixelMapFormat.RGBA_8888,
      pixelFormat: image.PixelMapFormat.RGBA_8888,
      alphaType: image.AlphaType.PREMUL,
    };
    const pixelMap = image.createPixelMapSync(buffer, opts);
    cache.set(markup, pixelMap);
    return pixelMap;
  } catch (error) {
    console.warn(`[NSH] SVG rasterization failed: ${String(error)}`);
    cache.set(markup, null);
    return undefined;
  }
}

function isImageSource(sym: string): boolean {
  const clean = sym.split(/[?#]/)[0].toLowerCase();
  if (
    sym.startsWith("/") ||
    sym.includes("://") ||
    sym.startsWith("data:") ||
    sym.startsWith("file:")
  ) {
    return true;
  }
  return (
    clean.endsWith(".png") ||
    clean.endsWith(".jpg") ||
    clean.endsWith(".jpeg") ||
    clean.endsWith(".webp") ||
    clean.endsWith(".gif") ||
    clean.endsWith(".bmp") ||
    clean.endsWith(".svg")
  );
}

function symbolResource(sym: string): Resource {
  const cleanName = sym.startsWith("sys.symbol.") ? sym.slice("sys.symbol.".length) : sym;
  const res: Resource = {
    id: -1,
    type: 40000,
    params: [`sys.symbol.${cleanName}`],
    bundleName: "",
    moduleName: "",
  };
  return res;
}

@ObservedV2
class TabSettings {
  @Trace items: TabItem[] = [];
  @Trace selected: number = 0;
  appHidden: boolean = false;
  @Trace labelsHidden: boolean = false;
  pushHidden: boolean = false;
  @Trace hidden: boolean = false;
  @Trace tint?: string;
  @Trace selectedArgb: number = 0xff0a59f7;
  @Trace unselectedArgb: number = 0x99000000;
  @Trace colorMode: ThemeColorMode = ThemeColorMode.SYSTEM;
  readonly controller: TabsController;
  change: (index: number) => void;
  constructor(controller: TabsController, change: (index: number) => void) {
    this.controller = controller;
    this.change = change;
  }
}

function resolvedPixelMap(item: TabItem, selected: boolean): image.PixelMap | undefined {
  if (selected) {
    if (item.selectedSvgPixelMap !== undefined) {
      return item.selectedSvgPixelMap;
    }
    if (item.selectedIcon !== undefined && item.selectedIcon.length > 0) {
      return undefined;
    }
  }
  return item.svgPixelMap;
}

function resolvedSymbol(item: TabItem, selected: boolean): string | undefined {
  if (selected) {
    if (item.selectedSvgPixelMap !== undefined) {
      return undefined;
    }
    if (item.selectedIcon !== undefined && item.selectedIcon.length > 0) {
      return item.selectedIcon;
    }
  }
  if (item.svgPixelMap !== undefined) {
    return undefined;
  }
  return item.icon !== undefined && item.icon.length > 0 ? item.icon : undefined;
}

function hasResolvedIcon(item: TabItem, selected: boolean): boolean {
  return resolvedPixelMap(item, selected) !== undefined || resolvedSymbol(item, selected) !== undefined;
}

@ComponentV2
struct TabBarItemView {
  @Require @Param item: TabItem;
  @Require @Param index: number;
  @Require @Param settings: TabSettings;

  private isSelected(): boolean {
    return this.settings.selected === this.index;
  }

  private currentPixelMap(): image.PixelMap | undefined {
    return resolvedPixelMap(this.item, this.isSelected());
  }

  private currentSymbol(): string | undefined {
    return resolvedSymbol(this.item, this.isSelected());
  }

  private hasIcon(): boolean {
    return hasResolvedIcon(this.item, this.isSelected());
  }

  private currentArgb(): number {
    return this.isSelected() ? this.settings.selectedArgb : this.settings.unselectedArgb;
  }

  private currentIconColor(): ResourceColor {
    return this.isSelected()
      ? (this.settings.tint ?? $r("sys.color.icon_emphasize"))
      : $r("sys.color.icon_secondary");
  }

  private currentFontColor(): ResourceColor {
    return this.isSelected()
      ? (this.settings.tint ?? $r("sys.color.font_emphasize"))
      : $r("sys.color.font_secondary");
  }

  @Builder
  private itemIcon() {
    if (this.currentPixelMap() !== undefined) {
      Image(this.currentPixelMap()!)
        .width(24)
        .height(24)
        .objectFit(ImageFit.Contain)
        .colorFilter(colorFilterForArgb(this.currentArgb()));
    } else if (this.currentSymbol() !== undefined) {
      if (isImageSource(this.currentSymbol()!)) {
        Image(this.currentSymbol()!)
          .width(24)
          .height(24)
          .objectFit(ImageFit.Contain)
          .colorFilter(colorFilterForArgb(this.currentArgb()));
      } else {
        SymbolGlyph(symbolResource(this.currentSymbol()!))
          .fontSize("24vp")
          .fontColor([this.currentIconColor()]);
      }
    }
  }

  @Builder
  private itemBadgeContent() {
    if (this.hasIcon()) {
      this.itemIcon();
    } else {
      Text(this.item.title)
        .fontSize($r("sys.float.Caption_L"))
        .fontWeight(this.isSelected() ? FontWeight.Medium : FontWeight.Regular)
        .fontColor(this.currentFontColor())
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .padding({
          left: this.item.badge !== undefined && this.item.badge.length > 0 ? 16 : 10,
          right: this.item.badge !== undefined && this.item.badge.length > 0 ? 16 : 10,
          top: 4,
          bottom: 4,
        });
    }
  }

  build() {
    Column({ space: 4 }) {
      if (this.item.badge !== undefined) {
        Badge({
          value: this.item.badge,
          position: BadgePosition.RightTop,
          style:
            this.item.badge.length === 0
              ? {
                  badgeSize: 6,
                  badgeColor: $r("sys.color.warning"),
                }
              : {
                  badgeSize: 16,
                  fontSize: 10,
                  fontWeight: FontWeight.Medium,
                  color: $r("sys.color.font_on_primary"),
                  badgeColor: $r("sys.color.warning"),
                },
        }) {
          this.itemBadgeContent();
        };
      } else if (this.hasIcon()) {
        this.itemIcon();
      }
      if (this.hasIcon() ? !this.settings.labelsHidden : this.item.badge === undefined) {
        Text(this.item.title)
          .fontSize(this.hasIcon() ? $r("sys.float.Caption_M") : $r("sys.float.Caption_L"))
          .fontWeight(this.isSelected() ? FontWeight.Medium : FontWeight.Regular)
          .fontColor(this.currentFontColor())
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis });
      }
    }
    .width("100%")
    .constraintSize({ minHeight: 56 })
    .padding({ top: 4, bottom: 4 })
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .accessibilityText(
      this.item.badge !== undefined && this.item.badge.length > 0
        ? `${this.item.title}, ${this.item.badge}`
        : this.item.title,
    );
  }
}

@ComponentV2
struct NativeTabBarView {
  @Require @Param settings: TabSettings;

  @Builder
  private tabBarItemView(item: TabItem, index: number) {
    TabBarItemView({ item, index, settings: this.settings });
  }

  build() {
    WithTheme({ colorMode: this.settings.colorMode }) {
      Tabs({
        barPosition: BarPosition.End,
        index: this.settings.selected,
        controller: this.settings.controller,
      }) {
        ForEach(
          this.settings.items,
          (item: TabItem, index: number) => {
            TabContent() {
              Column()
            }.tabBar(this.tabBarItemView(item, index));
          },
          (item: TabItem, index: number): string =>
            `${index}:${item.title}:${item.icon ?? ""}:${item.svg ?? ""}:${item.selectedIcon ?? ""}:${item.selectedSvg ?? ""}:${item.badge ?? ""}:${item.svgPixelMap !== undefined ? 1 : 0}:${item.selectedSvgPixelMap !== undefined ? 1 : 0}`,
        )
      }
      .barMode(BarMode.Fixed)
      .barHeight(56)
      .barBackgroundBlurStyle(BlurStyle.COMPONENT_THICK, { colorMode: this.settings.colorMode })
      .divider({ strokeWidth: "1px", color: $r("sys.color.comp_divider") })
      .width("100%")
      .height(this.settings.hidden ? 0 : 56)
      .visibility(this.settings.hidden ? Visibility.None : Visibility.Visible)
      .scrollable(false)
      .onChange(this.settings.change)
    };
  }
}

@Builder
function tabBar(settings: TabSettings) {
  NativeTabBarView({ settings });
}

export class NativeTabBar {
  readonly node: FrameNode;
  private readonly ui: UIContext;
  private readonly builder: BuilderNode<[TabSettings]>;
  private readonly controller: TabsController = new TabsController();
  private readonly context: TabBarContext;
  private readonly mounted?: Set<NativeTabBar>;
  private readonly svgCache: Map<string, image.PixelMap | null> = new Map();
  private settings: TabSettings;
  private closed: boolean = false;
  constructor(
    ui: UIContext,
    context: TabBarContext,
    mounted?: Set<NativeTabBar>,
    colorMode: ThemeColorMode = ThemeColorMode.SYSTEM,
  ) {
    this.ui = ui;
    this.context = context;
    this.mounted = mounted;
    this.settings = new TabSettings(this.controller, (index: number) => {
      if (!this.closed && index !== this.settings.selected) {
        this.settings.selected = index;
        context.change(index);
      }
    });
    this.settings.colorMode = colorMode;
    this.updateIconColors();
    this.builder = new BuilderNode<[TabSettings]>(ui);
    this.builder.build(wrapBuilder(tabBar), this.settings);
    this.node = this.builder.getFrameNode()!;
    this.mounted?.add(this);
    context.height(56);
  }
  private resolveSystemColor(res: Resource, fallbackLight: number, fallbackDark: number): number {
    const resMgr = this.ui.getHostContext()?.resourceManager;
    let isDark = this.settings.colorMode === ThemeColorMode.DARK;
    if (!isDark && this.settings.colorMode === ThemeColorMode.SYSTEM && resMgr !== undefined) {
      try {
        isDark = resMgr.getConfigurationSync().colorMode === resourceManager.ColorMode.DARK;
      } catch {}
    }
    if (resMgr !== undefined) {
      try {
        let targetMgr: resourceManager.ResourceManager = resMgr;
        if (
          this.settings.colorMode === ThemeColorMode.DARK ||
          this.settings.colorMode === ThemeColorMode.LIGHT
        ) {
          const config = resMgr.getConfigurationSync();
          config.colorMode =
            this.settings.colorMode === ThemeColorMode.DARK
              ? resourceManager.ColorMode.DARK
              : resourceManager.ColorMode.LIGHT;
          targetMgr = resMgr.getOverrideResourceManager(config);
        }
        return targetMgr.getColorSync(res.id) >>> 0;
      } catch {}
    }
    return (isDark ? fallbackDark : fallbackLight) >>> 0;
  }
  private updateIconColors(): void {
    const sysSelected = this.resolveSystemColor(
      $r("sys.color.icon_emphasize"),
      0xff0a59f7,
      0xff317af7,
    );
    const sysUnselected = this.resolveSystemColor(
      $r("sys.color.icon_secondary"),
      0x99000000,
      0x99ffffff,
    );
    const parsedTint =
      this.settings.tint !== undefined ? parseCssColorArgb(this.settings.tint) : undefined;
    this.settings.selectedArgb = parsedTint !== undefined ? parsedTint : sysSelected;
    this.settings.unselectedArgb = sysUnselected;
  }
  private iconPixelSize(): number {
    try {
      const px = Math.round(this.ui.vp2px(24));
      if (Number.isFinite(px) && px >= 24) {
        return Math.min(256, px);
      }
    } catch {}
    return 72;
  }
  private rasterizeSvg(markup: string): image.PixelMap | undefined {
    return rasterizeSvgPixelMap(this.context, markup, this.iconPixelSize(), this.svgCache);
  }
  private resolveItems(raw: TabItemWire[], evicted: image.PixelMap[]): TabItem[] {
    const keep: Set<string> = new Set();
    const resolved: TabItem[] = [];
    for (const item of raw) {
      const svg = typeof item.svg === "string" && item.svg.length > 0 ? item.svg : undefined;
      const selectedSvg =
        typeof item.selectedSvg === "string" && item.selectedSvg.length > 0
          ? item.selectedSvg
          : undefined;
      if (svg !== undefined) {
        keep.add(svg);
      }
      if (selectedSvg !== undefined) {
        keep.add(selectedSvg);
      }
      resolved.push({
        title: typeof item.title === "string" ? item.title : "",
        icon: typeof item.icon === "string" && item.icon.length > 0 ? item.icon : undefined,
        svg,
        svgPixelMap: svg !== undefined ? this.rasterizeSvg(svg) : undefined,
        selectedIcon:
          typeof item.selectedIcon === "string" && item.selectedIcon.length > 0
            ? item.selectedIcon
            : undefined,
        selectedSvg,
        selectedSvgPixelMap:
          selectedSvg !== undefined ? this.rasterizeSvg(selectedSvg) : undefined,
        badge: typeof item.badge === "string" ? item.badge : undefined,
      });
    }
    this.svgCache.forEach((pixelMap: image.PixelMap | null, key: string): void => {
      if (!keep.has(key)) {
        this.svgCache.delete(key);
        if (pixelMap !== null) {
          evicted.push(pixelMap);
        }
      }
    });
    return resolved;
  }
  setColorMode(colorMode: ThemeColorMode): void {
    if (this.closed || this.settings.colorMode === colorMode) {
      return;
    }
    this.settings.colorMode = colorMode;
    this.updateIconColors();
  }
  refresh(): void {
    if (this.closed) {
      return;
    }
    this.updateIconColors();
    this.builder.updateConfiguration();
  }
  updateProps(changes: TabProperty[]): void {
    if (this.closed) {
      return;
    }
    const prevSelected = this.settings.selected;
    const prevHidden = this.settings.hidden;
    const evicted: image.PixelMap[] = [];
    let tintChanged = false;
    for (const change of changes) {
      const propName = change.name.startsWith("$") ? change.name.slice(1) : change.name;
      switch (propName) {
        case "items":
          this.settings.items =
            change.removed || !Array.isArray(change.value)
              ? this.resolveItems([], evicted)
              : this.resolveItems(change.value as TabItemWire[], evicted);
          break;
        case "selectedIndex":
          this.settings.selected = change.removed ? 0 : (change.value as number);
          break;
        case "labelVisibility":
          this.settings.labelsHidden = !change.removed && change.value === "hidden";
          break;
        case "hidden":
          this.settings.appHidden = !change.removed && (change.value as boolean);
          break;
        case "pushHidden":
          this.settings.pushHidden = !change.removed && (change.value as boolean);
          break;
        case "tint":
          this.settings.tint =
            change.removed || change.value == null ? undefined : (change.value as string);
          tintChanged = true;
          break;
      }
    }
    if (tintChanged) {
      this.updateIconColors();
    }
    this.settings.hidden = this.settings.appHidden || this.settings.pushHidden;
    if (this.settings.selected !== prevSelected) {
      try {
        this.controller.changeIndex(this.settings.selected);
      } catch {}
    }
    if (this.settings.hidden !== prevHidden) {
      this.context.height(this.settings.hidden ? 0 : 56);
    }
    if (evicted.length > 0) {
      setTimeout((): void => {
        for (const pixelMap of evicted) {
          pixelMap.release().catch((): void => {});
        }
      }, 0);
    }
  }
  dispose(): void {
    if (!this.closed) {
      this.closed = true;
      this.mounted?.delete(this);
      this.builder.dispose();
      this.svgCache.forEach((pixelMap: image.PixelMap | null): void => {
        if (pixelMap !== null) {
          pixelMap.release().catch((): void => {});
        }
      });
      this.svgCache.clear();
    }
  }
}
