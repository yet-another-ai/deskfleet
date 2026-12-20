import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { store } from "./store";
import type { LayoutEvent } from "./types";
import { Btn, Icon } from "./widgets";

const MODIFIERS: ReadonlyArray<readonly [string, string, number]> = [
  ["Ctrl", "ControlLeft", 0], ["Alt", "AltLeft", 1], ["Shift", "ShiftLeft", 2], ["Meta", "MetaLeft", 3],
];
const ROWS: ReadonlyArray<{ id: string; keys: ReadonlyArray<readonly [string, string]> }> = [
  { id: "r1", keys: [["Esc", "Escape"], ["Tab", "Tab"], ["⌫", "Backspace"], ["↵", "Enter"], ["Ins", "Insert"], ["Del", "Delete"]] },
  { id: "r2", keys: [["←", "ArrowLeft"], ["↓", "ArrowDown"], ["↑", "ArrowUp"], ["→", "ArrowRight"], ["Home", "Home"], ["End", "End"]] },
  { id: "r3", keys: [["F1", "F1"], ["F2", "F2"], ["F3", "F3"], ["F4", "F4"], ["F5", "F5"], ["F6", "F6"]] },
  { id: "r4", keys: [["F7", "F7"], ["F8", "F8"], ["F9", "F9"], ["F10", "F10"], ["F11", "F11"], ["F12", "F12"]] },
  { id: "r5", keys: [["A", "KeyA"], ["C", "KeyC"], ["V", "KeyV"], ["X", "KeyX"], ["Z", "KeyZ"], ["Space", "Space"]] },
  { id: "r6", keys: [["PgUp", "PageUp"], ["PgDn", "PageDown"]] },
];

function KeyButton(props: { title: string; selected?: boolean; onPress: () => void }) {
  return (
    <Button
      class={`flex-1 min-w-0 items-center justify-center rounded-[6px] border hover:bg-hover disabled:opacity-40 ${
        props.selected ? "border-primary bg-hover" : "border-border bg-control"
      }`}
      style={{ height: store.mobile ? 40 : 32 }}
      disabled={!store.controlsEnabled}
      accessibilityLabel={props.title}
      onPress={props.onPress}
    >
      <Text class={`text-[13px] ${props.selected ? "text-primary" : "text-foreground"}`}>{props.title}</Text>
    </Button>
  );
}

export function HackerKeyboardPanel() {
  return (
    <Scroll
      class="w-full max-w-[520px] max-h-[400px] shrink rounded-[12px] border border-border bg-surface shadow-lg"
      accessibilityLabel={t("hackerKeyboard")}
      onStartShouldSetResponder={() => true}
    >
      <View class="gap-1 p-2">
        <View class="flex-row items-center justify-between">
          <Text class="text-[13px] text-foreground">{t("hackerKeyboard")}</Text>
          <Btn variant="icon" title={t("hideKeyboard")} icon="close" onPress={() => store.toggleHacker()} />
        </View>

        <View class="flex-row gap-1">
          <Each of={MODIFIERS as Array<readonly [string, string, number]>} key={(m: readonly [string, string, number]) => m[1]}>
            {(m: () => readonly [string, string, number]) => (
              <KeyButton
                title={m()[0]}
                selected={Boolean(store.host.modifiers[m()[2]])}
                onPress={() => store.emit({ type: "toggleModifier", value: m()[1] })}
              />
            )}
          </Each>
        </View>

        <Each of={ROWS as Array<{ id: string; keys: ReadonlyArray<readonly [string, string]> }>} key={(r: { id: string }) => r.id}>
          {(r: () => { id: string; keys: ReadonlyArray<readonly [string, string]> }) => (
            <View class="flex-row gap-1">
              <Each of={r().keys as Array<readonly [string, string]>} key={(k: readonly [string, string]) => k[1]}>
                {(k: () => readonly [string, string]) => (
                  <KeyButton title={k()[0]} onPress={() => store.emit({ type: "key", value: k()[1] })} />
                )}
              </Each>
            </View>
          )}
        </Each>

        <Text class="text-[11px] text-muted-foreground">{t("keyboardModifiersHint")}</Text>
      </View>
    </Scroll>
  );
}

export function MobileInputBar() {
  const hasText = () => store.host.composingText.length > 0;
  const displayText = () => {
    const text = store.host.composingText;
    if (text.length > 0) {
      return store.host.inputSecure ? "•".repeat(Array.from(text).length) : text;
    }
    return t(store.host.inputSecure ? "passwordInputPlaceholder" : "inputBoxPlaceholder");
  };

  return (
    <View
      class="w-full max-w-[520px] h-12 shrink-0 flex-row items-center gap-2 pl-3 pr-1 rounded-[12px] border border-border bg-surface shadow-lg"
      onStartShouldSetResponder={() => true}
      onLayout={(e: LayoutEvent) => store.setBarBounds(e.bounds)}
    >
      <If when={store.host.inputSecure}>
        <Icon name="lock" size={14} />
      </If>
      <Text
        class={`flex-1 min-w-0 text-[14px] ${hasText() ? "text-foreground" : "text-muted-foreground"}`}
        style={{ numberOfLines: 1, textOverflow: hasText() ? "ellipsis-start" : "ellipsis" }}
      >
        {displayText()}
      </Text>
      <Btn variant="icon" title={t("hideKeyboard")} icon="close" onPress={() => store.emit({ type: "toggleKeyboard" })} />
    </View>
  );
}
