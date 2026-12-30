import { mapAsciiCharToDomCode, serializeTextCommitCommand } from './ViewerProtocol';

export interface ParsedControlEffect {
  type: string;
  boolValue: boolean;
  optionalBool: boolean | null;
  stringValue: string;
  modifiers: [boolean, boolean, boolean, boolean];
  chordCodes: Array<string>;
  emitJson: string | null;
}

export function parseControlEffectsJson(effectsJson: string): Array<ParsedControlEffect> {
  try {
    const raw = JSON.parse(effectsJson) as Array<Record<string, unknown>>;
    if (!Array.isArray(raw)) {
      return [];
    }
    const out: Array<ParsedControlEffect> = [];
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i];
      if (!item || typeof item !== 'object') {
        continue;
      }
      const type = typeof item.type === 'string' ? item.type : '';
      const val = item.value;
      const mods: [boolean, boolean, boolean, boolean] = Array.isArray(val)
        ? [val[0] === true, val[1] === true, val[2] === true, val[3] === true]
        : [false, false, false, false];
      const chordCodes: Array<string> = [];
      if (Array.isArray(val)) {
        for (let j = 0; j < val.length; j++) {
          if (typeof val[j] === 'string') {
            chordCodes.push(val[j] as string);
          }
        }
      }
      out.push({
        type,
        boolValue: val === true,
        optionalBool: typeof val === 'boolean' ? val : null,
        stringValue: typeof val === 'string' ? val : '',
        modifiers: mods,
        chordCodes,
        emitJson: type === 'emit' && val !== undefined ? JSON.stringify(val) : null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function serializeViewerErrorEvent(message: string): string {
  return JSON.stringify({ type: 'error', error: message });
}

export function serializeSessionChangedAction(wasEnabled: boolean, displayChanged: boolean): string {
  return JSON.stringify({
    type: 'sessionChanged',
    value: { wasEnabled, displayChanged },
  });
}

export function serializePauseInputCommand(paused: boolean): string {
  return JSON.stringify({ type: 'pauseInput', paused });
}

export function serializeClipboardCommand(text: string): string {
  return JSON.stringify({ type: 'clipboard', text });
}

const MODIFIER_CODES: Array<string> = ['ControlLeft', 'AltLeft', 'ShiftLeft', 'MetaLeft'];
const ALL_MODIFIER_SET: Set<string> = new Set<string>([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
]);

interface KeyInputEvent {
  type: 'key';
  code: string;
  pressed: boolean;
  repeat: boolean;
}

/** Shared keyboard & one-shot Hacker modifier state machine for HarmonyOS remote desktop input. */
export class OhosRemoteDesktopInput {
  enabled: boolean = false;
  pasteCode: string = 'ControlLeft';
  pasteShift: boolean = false;
  secure: boolean = false;
  modifiers: [boolean, boolean, boolean, boolean] = [false, false, false, false];

  private readonly hardwareKeys: Set<string> = new Set<string>();
  private readonly hardwareModifiers: Set<string> = new Set<string>();
  private readonly keyChords: Map<string, Array<string>> = new Map<string, Array<string>>();
  private readonly sendCommand: (commandJson: string) => void;
  private readonly sendSequence: (eventsJson: string) => void;
  private readonly beforePaste: () => void;

  constructor(
    sendCommand: (commandJson: string) => void,
    sendSequence: (eventsJson: string) => void,
    beforePaste: () => void,
  ) {
    this.sendCommand = sendCommand;
    this.sendSequence = sendSequence;
    this.beforePaste = beforePaste;
  }

  setModifiers(next: [boolean, boolean, boolean, boolean]): void {
    this.modifiers = [next[0], next[1], next[2], next[3]];
  }

  clearModifiers(): void {
    this.modifiers = [false, false, false, false];
  }

  clearHolds(preserveModifiers: boolean): void {
    if (!preserveModifiers) {
      this.clearModifiers();
    }
    this.hardwareKeys.clear();
    this.hardwareModifiers.clear();
    this.keyChords.clear();
  }

  hardwareKey(domCode: string, pressed: boolean): boolean {
    if (!this.enabled) {
      return false;
    }
    let repeat = false;
    if (!ALL_MODIFIER_SET.has(domCode)) {
      if (pressed) {
        if (this.hardwareKeys.has(domCode)) {
          repeat = true;
        } else {
          this.hardwareKeys.add(domCode);
        }
      } else if (!this.hardwareKeys.delete(domCode)) {
        return false;
      }
    }
    const events: Array<KeyInputEvent> = [];
    this.appendKeyEvents(events, domCode, pressed, repeat);
    this.dispatchSequence(events);
    return true;
  }

  stroke(code: string): void {
    if (!this.enabled) {
      return;
    }
    const events: Array<KeyInputEvent> = [];
    this.appendKeyEvents(events, code, true, false);
    this.appendKeyEvents(events, code, false, false);
    this.dispatchSequence(events);
  }

  commitText(text: string): void {
    if (!this.enabled || text.length === 0) {
      return;
    }
    if (text === '\n' || text === '\r' || text === '\r\n') {
      this.stroke('Enter');
      return;
    }
    if (text === '\t') {
      this.stroke('Tab');
      return;
    }
    const shortcutCode = text.length === 1 ? mapAsciiCharToDomCode(text) : null;
    if (this.selectedModifierList().length > 0 && shortcutCode !== null) {
      this.stroke(shortcutCode);
      return;
    }
    this.clearHolds(false);
    this.sendCommand(serializeTextCommitCommand(text, this.pasteCode, this.pasteShift, this.secure));
  }

  private isModifierHeld(code: string): boolean {
    if (this.hardwareModifiers.has(code)) {
      return true;
    }
    for (const chord of this.keyChords.values()) {
      if (chord.includes(code)) {
        return true;
      }
    }
    return false;
  }

  private selectedModifierList(): Array<string> {
    const out: Array<string> = [];
    for (let i = 0; i < MODIFIER_CODES.length; i++) {
      if (this.modifiers[i]) {
        out.push(MODIFIER_CODES[i]);
      }
    }
    return out;
  }

  private appendKeyEvents(out: Array<KeyInputEvent>, code: string, pressed: boolean, repeat: boolean): void {
    if (ALL_MODIFIER_SET.has(code)) {
      const wasHeld = this.isModifierHeld(code);
      if (pressed) {
        this.hardwareModifiers.add(code);
      } else {
        this.hardwareModifiers.delete(code);
      }
      const nowHeld = this.isModifierHeld(code);
      if (wasHeld !== nowHeld) {
        out.push({ type: 'key', code, pressed: nowHeld, repeat: false });
      }
      return;
    }
    const latched = this.selectedModifierList();
    if (pressed && !repeat && !this.keyChords.has(code) && latched.length > 0) {
      const newlyHeld = latched.filter(mod => !this.isModifierHeld(mod));
      this.keyChords.set(code, latched);
      this.clearModifiers();
      for (const mod of newlyHeld) {
        out.push({ type: 'key', code: mod, pressed: true, repeat: false });
      }
    }
    out.push({ type: 'key', code, pressed, repeat });
    if (!pressed) {
      const chord = this.keyChords.get(code);
      if (chord !== undefined) {
        this.keyChords.delete(code);
        for (let i = chord.length - 1; i >= 0; i--) {
          if (!this.isModifierHeld(chord[i]!)) {
            out.push({ type: 'key', code: chord[i]!, pressed: false, repeat: false });
          }
        }
      }
    }
  }

  private dispatchSequence(events: Array<KeyInputEvent>): void {
    if (events.length === 0) {
      return;
    }
    if (events.some(ev => ev.pressed && !ev.repeat && (ev.code === 'KeyV' || ev.code === 'Insert'))) {
      this.beforePaste();
    }
    this.sendSequence(JSON.stringify(events));
  }
}
