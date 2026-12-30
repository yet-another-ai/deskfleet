import { Text, View, mount } from "nsh";
import { Toolbar, ToolbarSeparator } from "nsh/base";
import { t } from "nsh/i18n";
import { HackerKeyboardPanel, MobileInputBar } from "./keyboard";
import { CodecSection, ConfigPanel, ControlPanel, MonitorPanel } from "./panels";
import { initStore, store } from "./store";
import {
  MARGIN,
  MOBILE_CONTROL_HEIGHT,
  QUALITY_DOT_CLASS,
  QUALITY_KEYS,
  type LayoutEvent,
  type TouchEvent,
} from "./types";
import { Btn, Icon, ToolbarPopover, tip } from "./widgets";

const SLOT_ID = "__DESKFLEET_SLOT_ID__";

type Mode = "active" | "paused" | "viewOnly";

function ToolbarBar() {
  let dragStart: [number, number, number, number] | null = null;
  const expanded = () => !(store.mobile && store.connected && store.collapsed);
  const mode = (): Mode => (!store.ui.control ? "viewOnly" : store.host.paused ? "paused" : "active");
  const modeCurrent = () => t(mode() === "active" ? "panelControl" : mode() === "paused" ? "controlPaused" : "viewOnly");
  const modeIcon = () =>
    mode() === "paused" ? "pause" : mode() === "viewOnly" ? "eye" : !store.mobile ? "mouse" : store.host.relativeMouse ? "trackpad" : "pointer";
  const controlLabel = () => {
    const base = t("panelControl");
    const prefix = mode() === "active" ? base : `${base} · ${modeCurrent()}`;
    return store.ui.inputError ? `${prefix} · ${store.ui.inputError}` : prefix;
  };
  const rate = () => (store.stats.live ? `${Math.round(store.stats.fps)} fps` : "—");
  const monitorLabel = () => `${t("panelMonitor")} · ${t(QUALITY_KEYS[store.stats.quality])} · ${rate()}`;
  const positionStyle = () => {
    const pos = store.clampedOffset;
    if (pos) return { left: pos[0], top: pos[1] };
    return store.mobile
      ? { left: store.insets.left + MARGIN, top: store.insets.top + MARGIN }
      : { right: store.insets.right + MARGIN, top: store.insets.top + MARGIN };
  };

  return (
    <View
      class="absolute w-max"
      style={[positionStyle(), { maxWidth: Math.max(0, store.usable.width - 24) }]}
      onStartShouldSetResponder={() => true}
      onLayout={(e: LayoutEvent) => store.setToolbarBounds(e.bounds)}
    >
      <Toolbar
        accessibilityLabel={t("settings")}
        class="max-w-full flex-wrap items-center gap-0.5 p-1 rounded-[12px] border border-border bg-surface shadow-lg"
      >
        <View
          role="button"
          focusable
          class="shrink-0 rounded-[6px] items-center justify-center hover:bg-hover"
          style={{ width: store.mobile ? 44 : 20, height: store.mobile ? MOBILE_CONTROL_HEIGHT : 28 }}
          accessibilityLabel={t("moveControls")}
          tooltip={tip(t("moveControls"))}
          onFocus={() => store.setGripFocused(true)}
          onBlur={() => store.setGripFocused(false)}
          onStartShouldSetResponder={() => true}
          onResponderGrant={(e: TouchEvent) => {
            const [ox, oy] = store.toolbarOrigin();
            dragStart = [e.pageX, e.pageY, ox, oy];
            store.emit({ type: "releaseInput" });
            return true;
          }}
          onResponderMove={(e: TouchEvent) => {
            if (dragStart) {
              store.moveToolbar(dragStart[2] + (e.pageX - dragStart[0]), dragStart[3] + (e.pageY - dragStart[1]));
            }
          }}
          onResponderRelease={() => { dragStart = null; store.setGripFocused(false); }}
          onResponderTerminate={() => { dragStart = null; store.setGripFocused(false); }}
        >
          <Icon name="grip" tone="faint" size={14} />
        </View>

        <If when={store.mobile && store.connected}>
          <Btn
            variant="icon"
            title={t(store.collapsed ? "expandControls" : "collapseControls")}
            icon={store.collapsed ? "expand" : "collapse"}
            onPress={() => store.toggleCollapsed()}
          />
        </If>

        <If when={expanded()}>
          <If when={store.connected}>
            <ToolbarPopover
              panel="control"
              label={controlLabel()}
              title={t("panelControl")}
              trigger={
                <View class="flex-row items-center gap-1.5">
                  <Icon name={modeIcon()} tone={mode() === "active" ? "foreground" : "muted-foreground"} />
                  <If when={store.ui.inputError != null}>
                    <View class="w-2 h-2 shrink-0 rounded-full bg-warning" />
                  </If>
                  <If when={!store.mobile}>
                    <Text class={`text-[13px] ${mode() === "active" ? "text-foreground" : "text-muted-foreground"}`}>
                      {modeCurrent()}
                    </Text>
                    <Icon name="chevron" tone="faint" size={12} />
                  </If>
                </View>
              }
            >
              <ControlPanel />
            </ToolbarPopover>

            <ToolbarPopover
              panel="config"
              label={t("panelConfig")}
              title={t("panelConfig")}
              trigger={
                <View class="flex-row items-center gap-1.5">
                  <Icon name="settings" />
                  <If when={!store.mobile}>
                    <Text class="text-[13px] text-foreground">{t("panelConfig")}</Text>
                    <Icon name="chevron" tone="faint" size={12} />
                  </If>
                </View>
              }
            >
              <ConfigPanel />
            </ToolbarPopover>

            <ToolbarPopover
              panel="monitor"
              label={monitorLabel()}
              title={t("panelMonitor")}
              badge={
                <View class="flex-row items-center gap-1.5 h-[22px] px-2 rounded-full border border-border">
                  <View class={`w-2 h-2 shrink-0 rounded-full ${QUALITY_DOT_CLASS[store.stats.quality]}`} />
                  <Text class="text-xs text-foreground">{t(QUALITY_KEYS[store.stats.quality])}</Text>
                </View>
              }
              trigger={
                <View class="flex-row items-center gap-1.5">
                  <View class={`w-2 h-2 shrink-0 rounded-full ${QUALITY_DOT_CLASS[store.stats.quality]}`} />
                  <Text class="w-[44px] text-xs tabular-nums text-muted-foreground">{rate()}</Text>
                </View>
              }
            >
              <MonitorPanel />
            </ToolbarPopover>

            <If when={store.mobile}>
              <Btn
                variant="icon"
                title={t("systemKeyboard")}
                icon="keyboard"
                pressed={store.host.keyboardOpen}
                onPress={() => store.emit({ type: "toggleKeyboard" })}
              />
            </If>
          </If>

          <If when={!store.mobile && (store.connected || store.host.fullscreen)}>
            <If when={store.connected}>
              <ToolbarSeparator class="w-px h-4 mx-0.5 bg-border" />
            </If>
            <Btn
              variant="icon"
              title={t(store.host.fullscreen ? "exitFullscreen" : "fullscreen")}
              icon={store.host.fullscreen ? "minimize" : "maximize"}
              onPress={() => store.emit({ type: "toggleFullscreen" })}
            />
          </If>

          <If when={store.mobile && store.host.canDrawer}>
            <If when={store.connected}>
              <ToolbarSeparator class="w-px h-4 mx-0.5 bg-border" />
            </If>
            <Btn
              variant="icon"
              title={t(store.host.drawer ? "exitDrawer" : "enterDrawer")}
              icon={store.host.drawer ? "maximize" : "drawer"}
              onPress={() => store.emit({ type: "toggleDrawer" })}
            />
          </If>

          <If when={store.mobile && !store.connected}>
            <Btn variant="icon" title={t("close")} icon="close" onPress={() => store.emit({ type: "close" })} />
          </If>
        </If>
      </Toolbar>
    </View>
  );
}

function ViewerControls() {
  return (
    <View
      class="relative w-full h-full items-center justify-center"
      style={{ pointerEvents: store.connected ? "box-none" : "auto" }}
    >
      <If when={!store.connected}>
        <View
          class="w-[420px] items-center gap-3 p-6"
          style={{ maxWidth: Math.max(0, store.usable.width - 48) }}
          onStartShouldSetResponder={() => true}
        >
          <Icon name="monitor" tone={store.ui.status === "error" ? "destructive" : "primary"} size={28} />
          <Text class="text-[14px] text-foreground">{store.statusText}</Text>
          <If when={store.ui.error}>
            {(err: () => string) => <Text class="text-[13px] text-muted-foreground">{err()}</Text>}
          </If>
          <If when={store.ui.status === "error" && (store.ui.availableCodecs.length > 0 || store.ui.codecPreference !== "auto")}>
            <CodecSection />
          </If>
          <View class="flex-row flex-wrap justify-center gap-2">
            <If
              when={store.ui.status === "connecting" || store.ui.status === "starting"}
              else={<Btn title={t("connect")} onPress={() => store.emit({ type: "reconnect" })} />}
            >
              <Btn variant="danger" title={t("disconnect")} onPress={() => store.emit({ type: "disconnect" })} />
            </If>
          </View>
        </View>
      </If>

      <If when={store.hackerOpen || store.showInputBar}>
        <View
          class="absolute inset-0 justify-end items-center gap-2"
          style={{
            pointerEvents: "box-none",
            paddingTop: store.insets.top + 56,
            paddingRight: store.insets.right + MARGIN,
            paddingBottom: store.insets.bottom + MARGIN,
            paddingLeft: store.insets.left + MARGIN,
          }}
        >
          <If when={store.hackerOpen}><HackerKeyboardPanel /></If>
          <If when={store.showInputBar && !store.hackerOpen}><MobileInputBar /></If>
        </View>
      </If>

      <ToolbarBar />
    </View>
  );
}

mount(() => {
  initStore(SLOT_ID);
  return <ViewerControls />;
});
