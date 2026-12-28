import { Text, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { t } from "nsh/i18n";
import { store } from "./store";
import {
  HISTORY_LENGTH,
  SPARK_HEIGHT,
  bitrateParts,
  codecChoiceName,
  codecLabel,
  displayLabel,
  shortcutsFor,
  type CodecPreference,
  type VideoRotation,
} from "./types";
import { Btn, Icon, PickerField, ToggleRow, tip } from "./widgets";

const ROTATIONS: ReadonlyArray<readonly [VideoRotation, string]> = [
  ["0", "0°"], ["90", "90°"], ["180", "180°"], ["270", "270°"],
];
const HEADING = "text-[11px] font-medium uppercase text-muted-foreground";

export function CodecSection() {
  const optionTitle = (c: CodecPreference) => (c === "auto" ? t("codecAuto") : codecChoiceName(c));
  const items = () =>
    (["auto", ...store.ui.availableCodecs] as CodecPreference[]).map((c) => ({
      value: c,
      title: optionTitle(c),
    }));

  return (
    <View class="w-full gap-1">
      <Text class={HEADING}>{t("codec")}</Text>
      <PickerField
        label={t("codec")}
        currentTitle={optionTitle(store.ui.codecPreference)}
        icon="settings"
        items={items()}
        value={store.ui.codecPreference}
        onChange={(v) => store.emit({ type: "selectCodec", value: v as CodecPreference })}
      />
    </View>
  );
}

export function ConfigPanel() {
  const displayItems = () =>
    store.ui.displays.map((d, i) => ({ value: String(d.id), title: displayLabel(d, i) }));
  const currentDisplay = () => {
    const idx = store.ui.displays.findIndex((d) => d.id === store.ui.displayId);
    return idx >= 0 ? displayLabel(store.ui.displays[idx], idx) : "";
  };

  return (
    <View class="gap-3.5">
      <If when={store.ui.displays.length > 0}>
        <View class="w-full gap-1">
          <Text class={HEADING}>{t("display")}</Text>
          <PickerField
            label={t("display")}
            currentTitle={currentDisplay()}
            icon="monitor"
            items={displayItems()}
            value={String(store.ui.displayId)}
            onChange={(v) => {
              const id = Number.parseInt(v, 10);
              if (!Number.isNaN(id)) store.emit({ type: "selectDisplay", value: id });
            }}
          />
        </View>
      </If>

      <If when={store.ui.availableCodecs.length > 0}>
        <CodecSection />
      </If>

      <View class="w-full gap-1">
        <Text class={HEADING}>{t("rotation")}</Text>
        <Tabs
          orientation="horizontal"
          accessibilityLabel={t("rotation")}
          class="relative flex-row p-0.5 gap-0.5 rounded-[8px] bg-hover"
          indicatorClass="inset-y-0.5 rounded-[6px] bg-surface border border-border"
        >
          <Each of={ROTATIONS as Array<readonly [VideoRotation, string]>} key={(r: readonly [VideoRotation, string]) => r[0]}>
            {(r: () => readonly [VideoRotation, string]) => (
              <Tab
                class="flex-1 items-center justify-center rounded-[6px]"
                style={{ height: store.extent(32) - 4 }}
                selected={store.host.rotation === r()[0]}
                accessibilityLabel={r()[1]}
                onPress={() => {
                  if (store.host.rotation !== r()[0]) store.emit({ type: "setRotation", value: r()[0] });
                }}
              >
                <Text class={`text-[13px] ${store.host.rotation === r()[0] ? "text-foreground" : "text-muted-foreground"}`}>
                  {r()[1]}
                </Text>
              </Tab>
            )}
          </Each>
        </Tabs>
      </View>

      <View>
        <ToggleRow
          title={t("control")}
          checked={store.ui.control}
          onChange={(on) => store.emit({ type: "setControl", value: on })}
        />
        <If when={store.ui.audioAvailable}>
          <ToggleRow
            title={t("audio")}
            checked={!store.ui.audioMuted}
            disabled={!store.connected}
            onChange={(on) => store.emit({ type: "setAudioMuted", value: !on })}
          />
        </If>
        <ToggleRow
          title={t("fullscreen")}
          checked={store.host.fullscreen}
          onChange={() => store.emit({ type: "toggleFullscreen" })}
        />
      </View>

      <View class="w-full gap-1">
        <Text class={HEADING}>{t("session")}</Text>
        <View class="flex-row flex-wrap gap-2">
          <Btn title={t("reconnect")} onPress={() => store.emit({ type: "reconnect" })} />
          <Btn variant="danger" title={t("disconnect")} onPress={() => store.emit({ type: "disconnect" })} />
          <If when={store.mobile && store.host.canDrawer}>
            <Btn title={t(store.host.drawer ? "exitDrawer" : "enterDrawer")} onPress={() => store.emit({ type: "toggleDrawer" })} />
          </If>
          <If when={store.mobile}>
            <Btn title={t("close")} onPress={() => store.emit({ type: "close" })} />
          </If>
        </View>
      </View>

      <If when={store.ui.settingsError}>
        {(err: () => string) => <Text class="text-xs text-destructive">{err()}</Text>}
      </If>
    </View>
  );
}

function PointerSection() {
  const disabled = () => !store.controlsEnabled;

  return (
    <If
      when={store.mobile}
      else={
        <View class="w-full gap-1">
          <Text class={HEADING}>{t("mouse")}</Text>
          <ToggleRow
            title={t("reverseScroll")}
            checked={store.host.reverseScroll}
            disabled={disabled()}
            onChange={(on) => store.emit({ type: "setReverseScroll", value: on })}
          />
        </View>
      }
    >
      <View class="w-full gap-1">
        <Text class={HEADING}>{t("touch")}</Text>
        <Tabs
          orientation="horizontal"
          accessibilityLabel={t("touch")}
          class={`relative flex-row p-0.5 gap-0.5 rounded-[8px] bg-hover ${disabled() ? "opacity-40" : ""}`}
          indicatorClass="inset-y-0.5 rounded-[6px] bg-surface border border-border"
        >
          <Tab
            class="flex-1 flex-row items-center justify-center gap-1.5 rounded-[6px]"
            style={{ height: store.extent(32) - 4 }}
            selected={!store.host.relativeMouse}
            disabled={disabled()}
            accessibilityLabel={t("touchDirect")}
            onPress={() => { if (store.host.relativeMouse) store.emit({ type: "toggleMouseMode" }); }}
          >
            <Icon name="pointer" tone={!store.host.relativeMouse ? "foreground" : "muted-foreground"} size={14} />
            <Text class={`text-[13px] ${!store.host.relativeMouse ? "text-foreground" : "text-muted-foreground"}`}>
              {t("touchDirect")}
            </Text>
          </Tab>
          <Tab
            class="flex-1 flex-row items-center justify-center gap-1.5 rounded-[6px]"
            style={{ height: store.extent(32) - 4 }}
            selected={store.host.relativeMouse}
            disabled={disabled()}
            accessibilityLabel={t("touchTrackpad")}
            onPress={() => { if (!store.host.relativeMouse) store.emit({ type: "toggleMouseMode" }); }}
          >
            <Icon name="trackpad" tone={store.host.relativeMouse ? "foreground" : "muted-foreground"} size={14} />
            <Text class={`text-[13px] ${store.host.relativeMouse ? "text-foreground" : "text-muted-foreground"}`}>
              {t("touchTrackpad")}
            </Text>
          </Tab>
        </Tabs>
        <ToggleRow
          title={t("dragMouse")}
          checked={store.host.dragging}
          disabled={disabled()}
          onChange={() => store.emit({ type: "toggleDrag" })}
        />
        <ToggleRow
          title={t("reverseScroll")}
          checked={store.host.reverseScroll}
          disabled={disabled()}
          onChange={(on) => store.emit({ type: "setReverseScroll", value: on })}
        />
        <ToggleRow
          title={t("pinchZoom")}
          checked={store.host.pinchZoom}
          onChange={(on) => store.emit({ type: "setPinchZoom", value: on })}
        />
        <If when={store.host.pinchZoom}>
          <View class="flex-row items-center gap-2" style={{ minHeight: store.extent(32) }}>
            <Icon name="zoom" size={14} />
            <Text class="flex-1 text-[13px] text-foreground">{t("zoom")}</Text>
            <Text class="text-[13px] tabular-nums text-muted-foreground">{`${store.zoom.toFixed(1)}×`}</Text>
            <Btn title={t("resetZoom")} disabled={store.zoom <= 1.01} onPress={() => store.emit({ type: "resetZoom" })} />
          </View>
        </If>
      </View>
    </If>
  );
}

export function ControlPanel() {
  const disabled = () => !store.controlsEnabled;

  return (
    <View class="gap-3.5">
      <If
        when={store.ui.control}
        else={
          <View class="gap-1.5">
            <View class="flex-row items-center gap-2">
              <Icon name="eye" />
              <Text class="text-xs text-muted-foreground">{t("viewOnlyHint")}</Text>
            </View>
            <Btn title={t("allowControl")} onPress={() => store.emit({ type: "setControl", value: true })} />
          </View>
        }
      >
        <View class="gap-1.5">
          <ToggleRow
            title={t("sendInput")}
            checked={!store.host.paused}
            disabled={!store.ui.inputReady}
            onChange={() => store.emit({ type: "toggleControl" })}
          />
          <Text class={`text-xs ${store.ui.inputReady ? "text-muted-foreground" : "text-faint"}`}>
            {t(store.ui.inputReady ? "sendInputHint" : "inputWaiting")}
          </Text>
        </View>
      </If>

      <If when={store.ui.inputError}>
        {(err: () => string) => <Text class="text-xs text-warning">{err()}</Text>}
      </If>

      <If
        when={store.ui.control}
        else={<If when={store.mobile}><PointerSection /></If>}
      >
        <PointerSection />

        <View class="w-full gap-1">
          <Text class={HEADING}>{t("keyboard")}</Text>
          <If when={store.mobile}>
            <ToggleRow
              title={t("systemKeyboard")}
              checked={store.host.keyboardOpen}
              disabled={disabled()}
              onChange={() => {
                if (!store.host.keyboardOpen) store.closePanel();
                store.emit({ type: "toggleKeyboard" });
              }}
            />
            <ToggleRow
              title={t("autoKeyboard")}
              checked={store.host.autoKeyboard}
              onChange={(on) => store.emit({ type: "setAutoKeyboard", value: on })}
            />
          </If>
          <ToggleRow
            title={t("hackerKeyboard")}
            checked={store.hackerOpen}
            disabled={disabled()}
            onChange={() => store.toggleHacker()}
          />
          <If when={store.mobile && store.ui.platform !== "darwin"}>
            <ToggleRow
              title={t("terminalPaste")}
              checked={store.host.pasteShift}
              disabled={disabled()}
              onChange={(on) => store.emit({ type: "setPasteShift", value: on })}
            />
          </If>
          <View class="gap-0.5 pt-1">
            <Text class="text-xs text-muted-foreground">{t("shortcuts")}</Text>
            <View class="flex-row flex-wrap gap-1.5 pt-1">
              <Each
                of={shortcutsFor(store.ui.platform) as Array<readonly [string, readonly string[]]>}
                key={(item: readonly [string, readonly string[]]) => item[0]}
              >
                {(item: () => readonly [string, readonly string[]]) => (
                  <Btn
                    variant="chip"
                    title={item()[0]}
                    disabled={disabled()}
                    onPress={() => store.emit({ type: "shortcut", value: item()[1] })}
                  />
                )}
              </Each>
              <If when={store.ui.secureAttention}>
                <Btn
                  variant="chip"
                  title={t("sendSecureAttention")}
                  disabled={disabled()}
                  onPress={() => store.emit({ type: "secureAttention" })}
                />
              </If>
            </View>
          </View>
        </View>

        <View class="w-full gap-1">
          <Text class={HEADING}>{t("clipboardSection")}</Text>
          <ToggleRow
            title={t("clipboard")}
            checked={store.host.clipboardSharing}
            onChange={(on) => store.emit({ type: "setClipboardSharing", value: on })}
          />
          <Btn title={t("syncClipboard")} disabled={disabled()} onPress={() => store.emit({ type: "syncClipboard" })} />
        </View>
      </If>
    </View>
  );
}

interface SparkBar { key: number; empty: boolean; height: number; newest: boolean; tip: string }
interface TileCell { id: string; title: string; value: string }
interface TileRow { key: string; cells: [TileCell, TileCell] }

export function MonitorPanel() {
  const headline = () => (store.stats.live ? bitrateParts(store.stats.bitrateBps) : (["—", ""] as const));
  const bars = (): SparkBar[] => {
    const h = store.stats.history;
    const peak = Math.max(1, ...h);
    const pad = Math.max(0, HISTORY_LENGTH - h.length);
    const out: SparkBar[] = [];
    for (let i = 0; i < pad; i += 1) out.push({ key: i, empty: true, height: 0, newest: false, tip: "" });
    for (let i = 0; i < h.length; i += 1) {
      const [val, unit] = bitrateParts(h[i]);
      out.push({ key: pad + i, empty: false, height: Math.max(2, (h[i] / peak) * SPARK_HEIGHT), newest: i + 1 === h.length, tip: `${val} ${unit}` });
    }
    return out;
  };
  const rows = (): TileRow[] => {
    const m = store.stats;
    const live = (v: string) => (m.live ? v : "—");
    return (
      [
        ["frameRate", live(`${Math.round(m.fps)} fps`), "packetLoss", live(`${(m.packetLoss * 100).toFixed(1)}%`)],
        ["jitter", live(`${Math.round(m.jitterMs)} ms`), "resolution", live(`${m.width}×${m.height}`)],
        ["codec", codecLabel(store.ui.codec) || "—", "packetsLost", String(m.packetsLost)],
        ["skippedFrames", String(m.skippedFrames), "keyframeRequests", String(m.keyframeRequests)],
      ] as Array<[string, string, string, string]>
    ).map(([lk, lv, rk, rv]) => ({
      key: lk,
      cells: [
        { id: lk, title: t(lk), value: lv },
        { id: rk, title: t(rk), value: rv },
      ],
    }));
  };

  return (
    <View class="gap-3.5">
      <View class="gap-1.5">
        <Text class="text-xs text-muted-foreground">{t("bitrate")}</Text>
        <View class="flex-row items-end gap-1">
          <Text class="text-[28px] font-semibold tabular-nums text-foreground">{headline()[0]}</Text>
          <Text class="pb-[5px] text-[13px] text-muted-foreground">{headline()[1]}</Text>
        </View>
        <View class="flex-row items-end gap-0.5" style={{ height: SPARK_HEIGHT }}>
          <Each of={bars()} key={(b: SparkBar) => b.key}>
            {(b: () => SparkBar) => (
              <If when={!b().empty} else={<View class="flex-1" />}>
                <View
                  class={`flex-1 rounded-t-[2px] ${b().newest ? "bg-primary" : "bg-faint opacity-55"}`}
                  style={{ height: b().height }}
                  tooltip={tip(b().tip)}
                />
              </If>
            )}
          </Each>
        </View>
        <Text class="text-xs text-muted-foreground">{t("monitorHint")}</Text>
      </View>

      <View class="gap-1.5">
        <Each of={rows()} key={(r: TileRow) => r.key}>
          {(r: () => TileRow) => (
            <View class="flex-row gap-1.5">
              <Each of={r().cells} key={(c: TileCell) => c.id}>
                {(c: () => TileCell) => (
                  <View class="flex-1 min-w-0 gap-0.5 py-2 px-2.5 rounded-[8px] bg-hover">
                    <Text class="truncate text-[11px] text-muted-foreground">{c().title}</Text>
                    <Text class="truncate text-[14px] font-semibold tabular-nums text-foreground">{c().value}</Text>
                  </View>
                )}
              </Each>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}
