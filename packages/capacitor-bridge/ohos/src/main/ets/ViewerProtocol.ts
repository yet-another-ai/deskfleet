export type ViewerPresentation = 'fullscreen' | 'drawer' | 'hidden';

export interface ViewerUiEnvelope {
  rawJson: string;
  status: string;
  platform: string;
  displayId: number;
  control: boolean;
  inputReady: boolean;
  secureAttention: boolean;
  dark: boolean;
}

export interface ViewerPresentationSnapshot {
  sessionId: string | null;
  inDrawer: boolean;
}

export interface ViewerHostActions {
  toggleDrawer(sessionId: string, inDrawer: boolean): void;
  hideToBackground(sessionId: string): void;
  closeSession(sessionId: string): void;
}

export interface ParsedNatResponse {
  resultJson: string | null;
  error: string | null;
}

export interface ParsedPortMeta {
  op: string;
  peerId: string;
}

export const DEFAULT_VIEWER_SESSION_ID: string = 'default';

export function normalizeSessionId(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed.length > 0 ? trimmed : DEFAULT_VIEWER_SESSION_ID;
}

export function createDefaultViewerUiEnvelope(): ViewerUiEnvelope {
  return {
    rawJson: '{"status":"connecting","title":"DeskFleet","displays":[],"displayId":0,"control":false,"inputReady":false,"secureAttention":false}',
    status: 'connecting',
    platform: '',
    displayId: 0,
    control: false,
    inputReady: false,
    secureAttention: false,
    dark: true,
  };
}

export function serializePresentationChangedEvent(presentation: ViewerPresentation): string {
  return JSON.stringify({ type: 'presentationChanged', presentation });
}

const sessionUiEnvelopes: Map<string, ViewerUiEnvelope> = new Map<string, ViewerUiEnvelope>();
const sessionUiListeners: Map<string, Set<(envelope: ViewerUiEnvelope) => void>> = new Map<
  string,
  Set<(envelope: ViewerUiEnvelope) => void>
>();
const sessionEventEmitters: Map<string, (payloadJson: string) => void> = new Map<
  string,
  (payloadJson: string) => void
>();
const sessionClipboardSharing: Map<string, boolean> = new Map<string, boolean>();

const bridgePresentations: Map<string, ViewerPresentationSnapshot> = new Map<string, ViewerPresentationSnapshot>();
const bridgePresentationListeners: Map<string, Set<(snapshot: ViewerPresentationSnapshot) => void>> = new Map<
  string,
  Set<(snapshot: ViewerPresentationSnapshot) => void>
>();
const bridgeHostActions: Map<string, ViewerHostActions> = new Map<string, ViewerHostActions>();
const bridgeBackHandlers: Map<string, () => boolean> = new Map<string, () => boolean>();

export function isSessionClipboardSharingEnabled(sessionId: string): boolean {
  const value = sessionClipboardSharing.get(sessionId);
  return value === undefined ? true : value;
}

export function setSessionClipboardSharingEnabled(sessionId: string, enabled: boolean): void {
  sessionClipboardSharing.set(sessionId, enabled);
}

export function setSessionUiEnvelope(sessionId: string, next: ViewerUiEnvelope): void {
  sessionUiEnvelopes.set(sessionId, next);
  const listeners = sessionUiListeners.get(sessionId);
  if (listeners) {
    listeners.forEach((fn: (envelope: ViewerUiEnvelope) => void): void => {
      fn(next);
    });
  }
}

export function subscribeSessionUiEnvelope(
  sessionId: string,
  fn: (envelope: ViewerUiEnvelope) => void,
): () => void {
  let listeners = sessionUiListeners.get(sessionId);
  if (!listeners) {
    listeners = new Set<(envelope: ViewerUiEnvelope) => void>();
    sessionUiListeners.set(sessionId, listeners);
  }
  listeners.add(fn);
  fn(sessionUiEnvelopes.get(sessionId) ?? createDefaultViewerUiEnvelope());
  return (): void => {
    const current = sessionUiListeners.get(sessionId);
    if (current) {
      current.delete(fn);
      if (current.size === 0) {
        sessionUiListeners.delete(sessionId);
      }
    }
  };
}

export function setSessionEventEmitter(
  sessionId: string,
  emitter: ((payloadJson: string) => void) | null,
): void {
  if (emitter === null) {
    sessionEventEmitters.delete(sessionId);
  } else {
    sessionEventEmitters.set(sessionId, emitter);
  }
}

export function emitSessionJsonEvent(sessionId: string, payloadJson: string): void {
  const emitter = sessionEventEmitters.get(sessionId);
  if (emitter) {
    emitter(payloadJson);
  }
}

export function clearSessionState(sessionId: string): void {
  sessionUiEnvelopes.delete(sessionId);
  sessionUiListeners.delete(sessionId);
  sessionEventEmitters.delete(sessionId);
  sessionClipboardSharing.delete(sessionId);
}

export function setBridgeViewerPresentation(bridgeId: string, snapshot: ViewerPresentationSnapshot): void {
  bridgePresentations.set(bridgeId, snapshot);
  const listeners = bridgePresentationListeners.get(bridgeId);
  if (listeners) {
    listeners.forEach((fn: (next: ViewerPresentationSnapshot) => void): void => {
      fn(snapshot);
    });
  }
}

export function subscribeBridgeViewerPresentation(
  bridgeId: string,
  fn: (snapshot: ViewerPresentationSnapshot) => void,
): () => void {
  let listeners = bridgePresentationListeners.get(bridgeId);
  if (!listeners) {
    listeners = new Set<(snapshot: ViewerPresentationSnapshot) => void>();
    bridgePresentationListeners.set(bridgeId, listeners);
  }
  listeners.add(fn);
  fn(bridgePresentations.get(bridgeId) ?? { sessionId: null, inDrawer: false });
  return (): void => {
    const current = bridgePresentationListeners.get(bridgeId);
    if (current) {
      current.delete(fn);
      if (current.size === 0) {
        bridgePresentationListeners.delete(bridgeId);
      }
    }
  };
}

export function setBridgeHostActions(bridgeId: string, actions: ViewerHostActions | null): void {
  if (actions === null) {
    bridgeHostActions.delete(bridgeId);
  } else {
    bridgeHostActions.set(bridgeId, actions);
  }
}

export function toggleBridgeSessionDrawer(bridgeId: string, sessionId: string, inDrawer: boolean): void {
  const actions = bridgeHostActions.get(bridgeId);
  if (actions) {
    actions.toggleDrawer(sessionId, inDrawer);
  }
}

export function hideBridgeSessionToBackground(bridgeId: string, sessionId: string): void {
  const actions = bridgeHostActions.get(bridgeId);
  if (actions) {
    actions.hideToBackground(sessionId);
  }
}

export function closeBridgeSession(bridgeId: string, sessionId: string): void {
  const actions = bridgeHostActions.get(bridgeId);
  if (actions) {
    actions.closeSession(sessionId);
  }
}

export function isBridgeFullscreenPresented(bridgeId: string): boolean {
  const snapshot = bridgePresentations.get(bridgeId);
  return snapshot !== undefined && snapshot.sessionId !== null && !snapshot.inDrawer;
}

export function setBridgeBackHandler(bridgeId: string, handler: (() => boolean) | null): void {
  if (handler === null) {
    bridgeBackHandlers.delete(bridgeId);
  } else {
    bridgeBackHandlers.set(bridgeId, handler);
  }
}

export function clearBridgeBackHandler(bridgeId: string, handler: () => boolean): void {
  if (bridgeBackHandlers.get(bridgeId) === handler) {
    bridgeBackHandlers.delete(bridgeId);
  }
}

export function dispatchBridgeBackPress(bridgeId: string): boolean {
  const handler = bridgeBackHandlers.get(bridgeId);
  return handler ? handler() : false;
}

export function clearBridgeViewerHost(bridgeId: string): void {
  bridgePresentations.delete(bridgeId);
  bridgePresentationListeners.delete(bridgeId);
  bridgeHostActions.delete(bridgeId);
  bridgeBackHandlers.delete(bridgeId);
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

export function parseViewerUiCommand(rawJson: string): ViewerUiEnvelope | null {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (parsed.type !== 'ui' || !parsed.state || typeof parsed.state !== 'object') {
      return null;
    }
    const s = parsed.state as Record<string, unknown>;
    return {
      rawJson: JSON.stringify(s),
      status: typeof s.status === 'string' ? s.status : 'connecting',
      platform: typeof s.platform === 'string' ? s.platform : '',
      displayId: typeof s.displayId === 'number' ? s.displayId : 0,
      control: s.control === true,
      inputReady: s.inputReady === true,
      secureAttention: s.secureAttention === true,
      dark: s.theme !== 'light',
    };
  } catch {
    return null;
  }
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

export function serializeTextCommitCommand(text: string, pasteCode: string, pasteShift: boolean, secure: boolean = false): string {
  if (secure) {
    return JSON.stringify({
      type: 'text',
      text,
      pasteCode,
      pasteShift,
      secure: true,
    });
  }
  return JSON.stringify({
    type: 'text',
    text,
    pasteCode,
    pasteShift,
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

export function mapAsciiCharToDomCode(ch: string): string | null {
  if (ch.length !== 1) {
    return null;
  }
  const code = ch.charCodeAt(0);
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
    return `Key${ch.toUpperCase()}`;
  }
  if (code >= 48 && code <= 57) {
    return `Digit${ch}`;
  }
  if (ch === ' ') return 'Space';
  if (ch === '\n' || ch === '\r') return 'Enter';
  if (ch === '\t') return 'Tab';
  if (ch === '-' || ch === '_') return 'Minus';
  if (ch === '=' || ch === '+') return 'Equal';
  if (ch === '[' || ch === '{') return 'BracketLeft';
  if (ch === ']' || ch === '}') return 'BracketRight';
  if (ch === '\\' || ch === '|') return 'Backslash';
  if (ch === ';' || ch === ':') return 'Semicolon';
  if (ch === '\'' || ch === '"') return 'Quote';
  if (ch === ',' || ch === '<') return 'Comma';
  if (ch === '.' || ch === '>') return 'Period';
  if (ch === '/' || ch === '?') return 'Slash';
  if (ch === '`' || ch === '~') return 'Backquote';
  return null;
}

export interface PageCaptureCropRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function clampPageCaptureCropRegion(
  cssX: number | null,
  cssY: number | null,
  cssWidth: number | null,
  cssHeight: number | null,
  density: number,
  originX: number,
  originY: number,
  imageWidth: number,
  imageHeight: number,
): PageCaptureCropRegion | null {
  if (imageWidth <= 0 || imageHeight <= 0) {
    return null;
  }
  const minX = Math.max(0, Math.min(Math.floor(originX), imageWidth));
  const minY = Math.max(0, Math.min(Math.floor(originY), imageHeight));
  if (cssX === null || cssY === null || cssWidth === null || cssHeight === null) {
    const fullWidth = imageWidth - minX;
    const fullHeight = imageHeight - minY;
    if (fullWidth <= 0 || fullHeight <= 0) {
      return null;
    }
    return { x: minX, y: minY, width: fullWidth, height: fullHeight };
  }
  if (
    !Number.isFinite(cssX) ||
    !Number.isFinite(cssY) ||
    !Number.isFinite(cssWidth) ||
    !Number.isFinite(cssHeight) ||
    cssWidth <= 0 ||
    cssHeight <= 0 ||
    !Number.isFinite(density) ||
    density <= 0
  ) {
    return null;
  }
  const rawLeft = minX + Math.floor(cssX * density);
  const rawTop = minY + Math.floor(cssY * density);
  const rawRight = minX + Math.ceil((cssX + cssWidth) * density);
  const rawBottom = minY + Math.ceil((cssY + cssHeight) * density);
  const left = Math.max(minX, Math.min(rawLeft, imageWidth));
  const top = Math.max(minY, Math.min(rawTop, imageHeight));
  const right = Math.max(minX, Math.min(rawRight, imageWidth));
  const bottom = Math.max(minY, Math.min(rawBottom, imageHeight));
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) {
    return null;
  }
  return { x: left, y: top, width, height };
}
