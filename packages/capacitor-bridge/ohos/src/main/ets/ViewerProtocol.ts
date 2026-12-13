export interface ViewerDisplayOption {
  id: number;
  label: string;
}

export interface ViewerUiSnapshot {
  status: string;
  title: string;
  platform: string;
  codec: string;
  codecPreference: string;
  availableCodecs: Array<string>;
  displays: Array<ViewerDisplayOption>;
  displayId: number;
  control: boolean;
  audioAvailable: boolean;
  audioMuted: boolean;
  inputReady: boolean;
  error: string;
  locale: string;
  dark: boolean;
}

export interface ParsedNatResponse {
  resultJson: string | null;
  error: string | null;
}

export interface ParsedPortMeta {
  op: string;
  peerId: string;
}

export interface ParsedCommandMeta {
  type: string;
  uiState: ViewerUiSnapshot | null;
}

export function createDefaultViewerUiSnapshot(): ViewerUiSnapshot {
  return {
    status: 'connecting',
    title: 'DeskFleet',
    platform: '',
    codec: '',
    codecPreference: 'auto',
    availableCodecs: [],
    displays: [],
    displayId: 0,
    control: false,
    audioAvailable: false,
    audioMuted: false,
    inputReady: false,
    error: '',
    locale: 'zh',
    dark: true,
  };
}

let currentUiSnapshot: ViewerUiSnapshot = createDefaultViewerUiSnapshot();
const uiListeners: Set<(snapshot: ViewerUiSnapshot) => void> = new Set<(snapshot: ViewerUiSnapshot) => void>();
let viewerEventEmitter: ((payloadJson: string) => void) | null = null;
let abilityCloseHandler: (() => void) | null = null;

export function getViewerUiSnapshot(): ViewerUiSnapshot {
  return currentUiSnapshot;
}

export function setViewerUiSnapshot(next: ViewerUiSnapshot): void {
  currentUiSnapshot = next;
  uiListeners.forEach((fn: (snapshot: ViewerUiSnapshot) => void) => {
    fn(next);
  });
}

export function subscribeViewerUiSnapshot(fn: (snapshot: ViewerUiSnapshot) => void): () => void {
  uiListeners.add(fn);
  fn(currentUiSnapshot);
  return (): void => {
    uiListeners.delete(fn);
  };
}

export function setViewerEventEmitter(emitter: ((payloadJson: string) => void) | null): void {
  viewerEventEmitter = emitter;
}

export function emitViewerJsonEvent(payloadJson: string): void {
  if (viewerEventEmitter) {
    viewerEventEmitter(payloadJson);
  }
}

export function setRemoteDesktopCloseHandler(handler: (() => void) | null): void {
  abilityCloseHandler = handler;
}

export function requestCloseRemoteDesktopAbility(): void {
  if (abilityCloseHandler) {
    const fn = abilityCloseHandler;
    abilityCloseHandler = null;
    fn();
  }
}

export function parseNatResponse(rawJson: string): ParsedNatResponse {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (typeof parsed.error === 'string' && parsed.error.length > 0) {
      return { resultJson: null, error: parsed.error };
    }
    if (parsed.result && typeof parsed.result === 'object') {
      return {
        resultJson: JSON.stringify(parsed.result),
        error: null,
      };
    }
    return { resultJson: null, error: 'Missing NAT test result' };
  } catch (e) {
    const err = e as Error;
    return { resultJson: null, error: err.message ?? 'Invalid NAT test JSON' };
  }
}

export function parsePortCommandMeta(rawJson: string): ParsedPortMeta {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    return {
      op: typeof parsed.op === 'string' ? parsed.op : '',
      peerId: typeof parsed.peerId === 'string' ? parsed.peerId : '',
    };
  } catch {
    return { op: '', peerId: '' };
  }
}

export function serializeClosePortPeer(peerId: string): string {
  return JSON.stringify({ op: 'close', peerId });
}

export function extractRemoteClipboardText(eventJson: string): string | null {
  if (eventJson.indexOf('"clipboard"') < 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(eventJson) as Record<string, unknown>;
    if (parsed.type === 'clipboard' && typeof parsed.text === 'string' && parsed.text.length > 0) {
      return parsed.text;
    }
  } catch {
    return null;
  }
  return null;
}

export function isViewerClosedEvent(eventJson: string): boolean {
  if (eventJson.indexOf('"closed"') < 0 && eventJson.indexOf('"closeRequested"') < 0) {
    return false;
  }
  try {
    const parsed = JSON.parse(eventJson) as Record<string, unknown>;
    return parsed.type === 'closed' || parsed.type === 'closeRequested';
  } catch {
    return false;
  }
}

export function parseViewerCommandMeta(rawJson: string): ParsedCommandMeta {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const type = typeof parsed.type === 'string' ? parsed.type : '';
    if (type !== 'ui' || !parsed.state || typeof parsed.state !== 'object') {
      return { type, uiState: null };
    }
    const s = parsed.state as Record<string, unknown>;
    const displaysRaw = Array.isArray(s.displays) ? s.displays : [];
    const displays: Array<ViewerDisplayOption> = [];
    for (let i = 0; i < displaysRaw.length; i++) {
      const item = displaysRaw[i] as Record<string, unknown>;
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'number' ? item.id : 0;
      const num = typeof item.displayNumber === 'number' ? item.displayNumber : i + 1;
      const name = typeof item.name === 'string' && item.name.length > 0 ? ` · ${item.name}` : '';
      const w = typeof item.width === 'number' ? item.width : 0;
      const h = typeof item.height === 'number' ? item.height : 0;
      const dim = w > 0 && h > 0 ? ` (${w}×${h})` : '';
      displays.push({
        id,
        label: `#${num}${name}${dim}`,
      });
    }
    const codecsRaw = Array.isArray(s.availableCodecs) ? s.availableCodecs : [];
    const availableCodecs: Array<string> = [];
    for (let i = 0; i < codecsRaw.length; i++) {
      if (typeof codecsRaw[i] === 'string') {
        availableCodecs.push(codecsRaw[i] as string);
      }
    }
    const errStr =
      (typeof s.error === 'string' && s.error.length > 0 ? s.error : '') ||
      (typeof s.settingsError === 'string' && s.settingsError.length > 0 ? s.settingsError : '') ||
      (typeof s.inputError === 'string' && s.inputError.length > 0 ? s.inputError : '');

    return {
      type,
      uiState: {
        status: typeof s.status === 'string' ? s.status : 'connecting',
        title: typeof s.title === 'string' && s.title.length > 0 ? s.title : 'DeskFleet',
        platform: typeof s.platform === 'string' ? s.platform : '',
        codec: typeof s.codec === 'string' ? s.codec : '',
        codecPreference: typeof s.codecPreference === 'string' ? s.codecPreference : 'auto',
        availableCodecs,
        displays,
        displayId: typeof s.displayId === 'number' ? s.displayId : 0,
        control: s.control === true,
        audioAvailable: s.audioAvailable === true,
        audioMuted: s.audioMuted === true,
        inputReady: s.inputReady === true,
        error: errStr,
        locale: typeof s.locale === 'string' ? s.locale : 'en',
        dark: s.theme !== 'light',
      },
    };
  } catch {
    return { type: '', uiState: null };
  }
}

export function serializeSelectDisplayEvent(displayId: number): string {
  return JSON.stringify({ type: 'selectDisplay', displayId });
}

export function serializeSelectCodecEvent(codec: string): string {
  return JSON.stringify({ type: 'selectCodec', codec });
}

export function serializeSetControlEvent(control: boolean): string {
  return JSON.stringify({ type: 'setControl', control });
}

export function serializeSetAudioMutedEvent(muted: boolean): string {
  return JSON.stringify({ type: 'setAudioMuted', muted });
}

export function serializeSimpleViewerEvent(type: string): string {
  return JSON.stringify({ type });
}

export function serializeInputKeyCommand(code: string, pressed: boolean, repeat: boolean): string {
  return JSON.stringify({
    type: 'input',
    event: {
      type: 'key',
      code,
      pressed,
      repeat,
    },
  });
}

export function serializeInputWheelCommand(deltaX: number, deltaY: number): string {
  return JSON.stringify({
    type: 'input',
    event: {
      type: 'wheel',
      deltaX,
      deltaY,
    },
  });
}

export function serializeTextCommitCommand(text: string, remotePlatform: string): string {
  const pasteCode = remotePlatform === 'macos' ? 'MetaLeft' : 'ControlLeft';
  return JSON.stringify({
    type: 'text',
    text,
    pasteCode,
    pasteShift: false,
  });
}

const SPECIAL_KEY_MAP: Record<number, string> = {
  2012: 'ArrowUp',
  2013: 'ArrowDown',
  2014: 'ArrowLeft',
  2015: 'ArrowRight',
  2043: 'Comma',
  2044: 'Period',
  2045: 'AltLeft',
  2046: 'AltRight',
  2047: 'ShiftLeft',
  2048: 'ShiftRight',
  2049: 'Tab',
  2050: 'Space',
  2054: 'Enter',
  2055: 'Backspace',
  2056: 'Backquote',
  2057: 'Minus',
  2058: 'Equal',
  2059: 'BracketLeft',
  2060: 'BracketRight',
  2061: 'Backslash',
  2062: 'Semicolon',
  2063: 'Quote',
  2064: 'Slash',
  2068: 'PageUp',
  2069: 'PageDown',
  2070: 'Escape',
  2071: 'Delete',
  2072: 'ControlLeft',
  2073: 'ControlRight',
  2074: 'CapsLock',
  2076: 'MetaLeft',
  2077: 'MetaRight',
  2081: 'Home',
  2082: 'End',
  2083: 'Insert',
};

export function mapOhosKeyCodeToDomCode(keyCode: number): string | null {
  if (keyCode >= 2000 && keyCode <= 2009) {
    return `Digit${keyCode - 2000}`;
  }
  if (keyCode >= 2017 && keyCode <= 2042) {
    const ch = String.fromCharCode(65 + (keyCode - 2017));
    return `Key${ch}`;
  }
  if (keyCode >= 2090 && keyCode <= 2101) {
    return `F${keyCode - 2089}`;
  }
  const mapped = SPECIAL_KEY_MAP[keyCode];
  return typeof mapped === 'string' ? mapped : null;
}
