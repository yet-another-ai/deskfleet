import { Scroll, Text, View, token, untracked } from "nsh";
import { Button, Popover, Select, Switch, Tooltip } from "nsh/base";
import { t } from "nsh/i18n";
import { store } from "./store";
import { PANEL_WIDTH, ViewerIcon, type ColorToken, type Panel } from "./types";

export const tip = (title: string) => (
  <Tooltip class="px-2 py-1 rounded-[6px] border border-border bg-surface shadow-md">
    <Text class="text-xs text-foreground">{title}</Text>
  </Tooltip>
);

export const Icon = (props: { name: string; tone?: ColorToken; size?: number }) => (
  <ViewerIcon name={props.name} color={String(token(props.tone ?? "muted-foreground"))} size={props.size ?? 16} />
);

export function Btn(props: {
  title: string;
  variant?: "default" | "danger" | "icon" | "chip";
  icon?: string;
  disabled?: boolean;
  pressed?: boolean;
  onPress: () => void;
}) {
  const v = () => props.variant ?? "default";
  const size = () => store.extent(v() === "icon" || v() === "chip" ? 28 : 32);
  return (
    <Button
      class={
        v() === "danger"
          ? "px-3 flex-row items-center justify-center gap-1.5 rounded-[6px] border border-destructive/30 bg-destructive/10 hover:bg-destructive/15 disabled:opacity-40"
          : v() === "icon"
            ? `items-center justify-center rounded-[6px] hover:bg-hover disabled:opacity-40${props.pressed ? " bg-hover" : ""}`
            : v() === "chip"
              ? "px-2.5 items-center justify-center rounded-[6px] border border-border bg-control hover:bg-hover disabled:opacity-40"
              : "px-3 flex-row items-center justify-center rounded-[6px] border border-border bg-control hover:bg-hover disabled:opacity-40"
      }
      style={v() === "icon" ? { width: size(), height: size() } : { height: size() }}
      accessibilityLabel={props.title}
      disabled={props.disabled ?? false}
      tooltip={v() === "icon" ? tip(props.title) : undefined}
      onPress={props.onPress}
    >
      <If when={v() === "icon"}>
        <Icon name={props.icon ?? ""} />
      </If>
      <If when={v() === "danger"}>
        <Icon name="unplug" tone="destructive" size={14} />
        <Text class="text-[13px] text-destructive">{props.title}</Text>
      </If>
      <If when={v() === "default" || v() === "chip"}>
        <Text class={`${v() === "chip" ? "text-xs" : "text-[13px]"} text-foreground`}>{props.title}</Text>
      </If>
    </Button>
  );
}

export function ToggleRow(props: {
  title: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Switch
      checked={props.checked}
      disabled={props.disabled ?? false}
      accessibilityLabel={props.title}
      hitSlop={4}
      class="w-full flex-row-reverse items-center gap-3 disabled:opacity-40"
      style={{ minHeight: store.extent(32) }}
      trackClass={`w-9 h-5 rounded-full p-0.5 flex-row items-center ${props.checked ? "justify-end bg-primary" : "justify-start bg-faint"}`}
      thumbClass="w-4 h-4 rounded-full bg-white shadow-sm"
      onChange={(e: { checked: boolean }) => props.onChange(e.checked)}
    >
      <Text class="flex-1 min-w-0 text-[13px] text-foreground">{props.title}</Text>
    </Switch>
  );
}

export function PickerField(props: {
  label: string;
  currentTitle: string;
  icon: string;
  items: Array<{ value: string; title: string }>;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Select
      accessibilityLabel={props.label}
      margin={12}
      offset={4}
      items={props.items}
      value={props.value}
      popupClass="bg-surface border border-border rounded-lg shadow-lg p-1"
      itemClass="text-foreground text-[13px] px-2 py-2 rounded-md focus:bg-hover"
      onChange={(e: { value: string | null }) => { if (e.value != null) props.onChange(e.value); }}
      onOpenChange={(e: { open: boolean }) => store.setSelectOpen(e.open)}
      trigger={
        <View
          class="w-full flex-row items-center gap-2 px-2 rounded-[6px] border border-border bg-control"
          style={{ height: store.extent(32) }}
        >
          <Icon name={props.icon} size={14} />
          <Text class="flex-1 min-w-0 truncate text-[13px] text-foreground">{props.currentTitle}</Text>
          <Icon name="chevron" size={14} />
        </View>
      }
    />
  );
}

export function ToolbarPopover(props: {
  panel: Panel;
  label: string;
  title: string;
  trigger: unknown;
  badge?: unknown;
  children?: unknown;
}) {
  const size = () => store.extent(28);
  const active = () => store.openPanel === props.panel;
  const maxHeight = () => Math.max(120, store.usable.height - 24);
  return (
    <Popover
      open={active()}
      onOpenChange={(e: { open: boolean }) => store.setPanel(props.panel, e.open)}
      placement="bottom"
      align={store.mobile ? "start" : "end"}
      offset={8}
      margin={12}
      closeOnEscape
      closeOnPressOutside
      popupClass="rounded-[12px] border border-border bg-surface shadow-lg"
      popupStyle={{
        width: Math.min(PANEL_WIDTH, Math.max(0, store.usable.width - 24)),
        maxHeight: maxHeight(),
      }}
      trigger={
        <View
          role="button"
          class={`flex-row items-center justify-center gap-1.5 rounded-[6px] hover:bg-hover ${active() ? "bg-hover" : ""}`}
          style={{ height: size(), minWidth: size(), paddingHorizontal: store.mobile ? 8 : 6 }}
          accessibilityLabel={props.label}
          tooltip={tip(props.label)}
        >
          {props.trigger}
        </View>
      }
    >
      <Scroll
        class="w-full"
        style={{ maxHeight: maxHeight() }}
        accessibilityLabel={props.title}
        onStartShouldSetResponder={() => true}
      >
        <View class="pt-2 px-3 pb-3 gap-3.5">
          <View class="flex-row items-center gap-2">
            <Text class="flex-1 min-w-0 truncate text-[14px] font-semibold text-foreground">{props.title}</Text>
            {untracked(() => props.badge)}
            <Btn variant="icon" title={t("hidePanel")} icon="close" onPress={() => store.closePanel()} />
          </View>
          {untracked(() => props.children)}
        </View>
      </Scroll>
    </Popover>
  );
}
