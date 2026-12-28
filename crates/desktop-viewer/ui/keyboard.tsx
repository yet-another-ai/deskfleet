import { Scroll, Text, View, type InputRef } from "nsh";
import { Button, Input } from "nsh/base";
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
  let inputRef: InputRef | null = null;
  let sent = store.host.composingText;
  let composing = false;
  let pending: string | null = null;
  let clearing = false;

  const commit = (text: string) => {
    if (clearing && !text.startsWith(sent)) {
      clearing = false;
      sent = text;
      return;
    }
    if (text.length < sent.length && sent.startsWith(text)) {
      const removed = Array.from(sent.slice(text.length)).length;
      sent = text;
      for (let i = 0; i < removed; i++) store.emit({ type: "key", value: "Backspace" });
      return;
    }
    const prevChars = Array.from(sent);
    const nextChars = Array.from(text);
    let shared = 0;
    while (shared < prevChars.length && shared < nextChars.length && prevChars[shared] === nextChars[shared]) shared++;
    const added = nextChars.slice(shared).join("");
    sent = text;
    if (added.length > 0) store.emit({ type: "text", value: added });
  };

  const clearInput = () => {
    if (!inputRef || sent.length === 0) {
      sent = "";
      pending = null;
      return;
    }
    clearing = true;
    inputRef.setSelection(0, sent.length);
    inputRef.insertText("");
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
      <Input
        ref={(el: InputRef | null) => { inputRef = el; }}
        class="flex-1 min-w-0 h-full text-[14px] text-foreground placeholder:text-muted-foreground"
        defaultValue={store.host.composingText}
        placeholder={t(store.host.inputSecure ? "passwordInputPlaceholder" : "inputBoxPlaceholder")}
        masked={store.host.inputSecure}
        autoFocus
        autoCorrect={false}
        autoCapitalize="none"
        submitBehavior="submit"
        pasteBehavior="report"
        accessibilityLabel={t("systemKeyboard")}
        onChange={(e: { value: string }) => {
          if (composing) pending = e.value;
          else commit(e.value);
        }}
        onCompositionChange={(e: { composing: boolean; text: string }) => {
          composing = e.composing;
          if (!e.composing && pending !== null) {
            const next = pending;
            pending = null;
            commit(next);
          }
        }}
        onPaste={(e: { text: string }) => {
          if (e.text) store.emit({ type: "text", value: e.text });
        }}
        onKeyPress={(e: { key: string }) => {
          if (e.key === "Backspace" && !composing && sent.length === 0) {
            store.emit({ type: "key", value: "Backspace" });
          }
        }}
        onSubmit={() => {
          if (pending !== null) {
            const next = pending;
            pending = null;
            commit(next);
          }
          store.emit({ type: "key", value: "Enter" });
          clearInput();
        }}
      />
      <Btn variant="icon" title={t("hideKeyboard")} icon="close" onPress={() => store.emit({ type: "toggleKeyboard" })} />
    </View>
  );
}
