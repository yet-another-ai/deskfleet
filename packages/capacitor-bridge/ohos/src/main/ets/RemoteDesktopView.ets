import { common } from '@kit.AbilityKit';
import { InputType, KeyboardAvoidMode, window } from '@kit.ArkUI';
import { deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import {
  viewerAttachControls,
  viewerControlEffects,
  viewerControlsHit,
  viewerControlsOwnFocus,
  viewerDetachControls,
  viewerResetTouch,
  viewerSendChord,
  viewerSendCommand,
  viewerSendPointer,
  viewerSendSequence,
  viewerSendTouch,
  viewerSendTouchFrame,
  viewerSurfaceChanged,
  viewerSurfaceCreated,
  viewerSurfaceDestroyed,
  viewerUpdateControls,
} from 'libnsh_platform_harmonyos.so';
import { NshSurface } from './generated/nsh';
import {
  OhosRemoteDesktopInput,
  parseControlEffectsJson,
  ParsedControlEffect,
  serializeClipboardCommand,
  serializePauseInputCommand,
  serializeSessionChangedAction,
  serializeViewerErrorEvent,
} from './RemoteDesktopInput';
import {
  clearBridgeBackHandler,
  closeBridgeSession,
  createDefaultViewerUiEnvelope,
  emitSessionJsonEvent,
  isBridgeFullscreenPresented,
  mapOhosKeyCodeToDomCode,
  setBridgeBackHandler,
  setSessionClipboardSharingEnabled,
  subscribeSessionUiEnvelope,
  toggleBridgeSessionDrawer,
  ViewerUiEnvelope,
} from './ViewerProtocol';

const IME_SENTINEL: string = ' ';

class DesktopSurfaceController extends XComponentController {
  onCreated: ((surfaceId: string, width: number, height: number) => void) | null = null;
  onChanged: ((surfaceId: string, width: number, height: number) => void) | null = null;
  onDestroyed: ((surfaceId: string) => void) | null = null;

  override onSurfaceCreated(surfaceId: string): void {
    const rect = this.getXComponentSurfaceRect();
    if (this.onCreated) {
      this.onCreated(surfaceId, rect.surfaceWidth, rect.surfaceHeight);
    }
  }

  override onSurfaceChanged(surfaceId: string, rect: SurfaceRect): void {
    if (this.onChanged) {
      this.onChanged(surfaceId, rect.surfaceWidth, rect.surfaceHeight);
    }
  }

  override onSurfaceDestroyed(surfaceId: string): void {
    if (this.onDestroyed) {
      this.onDestroyed(surfaceId);
    }
  }
}

/** Thin platform adapter for the shared Rust NSH remote desktop controls; no toolbar or keyboard UI lives here. */
@Component
export struct RemoteDesktopView {
  @Prop sessionId: string = 'default';
  @Prop bridgeId: string = '';
  @Prop inDrawer: boolean = false;

  @State private imeBuffer: string = IME_SENTINEL;
  private surface: NshSurface = new NshSurface(this.getUIContext(), { passThroughTouches: true });
  private xComponentController: DesktopSurfaceController = new DesktopSurfaceController();
  private input: OhosRemoteDesktopInput = new OhosRemoteDesktopInput(
    (cmd: string): void => {
      viewerSendCommand(this.sessionId, cmd);
    },
    (seq: string): void => {
      viewerSendSequence(this.sessionId, seq);
    },
    (): void => {
      this.syncLocalClipboardToRemote(false);
    },
  );
  private ui: ViewerUiEnvelope = createDefaultViewerUiEnvelope();
  private unsubscribeUi: (() => void) | null = null;
  private mainWindow: window.Window | null = null;
  private controlsHandle: number = 0;
  private destroyed: boolean = false;
  private closeSent: boolean = false;

  private readonly canDrawer: boolean = deviceInfo.deviceType !== '2in1';
  private paused: boolean = false;
  private relativeMouse: boolean = false;
  private relativeMouseBeforeDrag: boolean | null = null;
  private reverseScroll: boolean = false;
  private clipboardSharing: boolean = true;
  private dragging: boolean = false;
  /** True while a remote surface gesture is in progress; skips controls hit-tests mid-gesture. */
  private remoteTouchActive: boolean = false;
  private pinchZoom: boolean = true;
  private fullscreen: boolean = deviceInfo.deviceType !== '2in1';
  private keyboardOpen: boolean = false;
  private imeFocused: boolean = false;
  private imeVisible: boolean = false;
  private suppressImeChange: boolean = false;
  private imeComposing: boolean = false;
  @State private inputSecure: boolean = false;

  private insets: Array<number> = [0, 0, 0, 0];

  private heldMouseMask: number = 0;

  private readonly onBackPressCallback = (): boolean => this.handleBackPress();

  private readonly onAvoidAreaChange = (_opts: window.AvoidAreaOptions): void => {
    this.refreshWindowInsets();
  };

  private readonly onKeyboardHeightChange = (heightPx: number): void => {
    const wasVisible = this.imeVisible;
    this.imeVisible = heightPx > 0;
    if (wasVisible && !this.imeVisible && (this.keyboardOpen || this.imeFocused)) {
      this.keyboardOpen = false;
      this.focusVideoSurface();
      this.dispatchAction('{"type":"keyboardHidden"}');
      return;
    }
    this.refreshWindowInsets();
  };

  aboutToAppear(): void {
    this.syncKeyboardAvoidMode();

    this.xComponentController.onCreated = (id: string, w: number, h: number): void => {
      try {
        viewerSurfaceCreated(this.sessionId, id, w, h);
      } catch (e) {
        const err = e as Error;
        emitSessionJsonEvent(this.sessionId, serializeViewerErrorEvent(err.message ?? String(e)));
      }
    };
    this.xComponentController.onChanged = (id: string, w: number, h: number): void => {
      viewerSurfaceChanged(this.sessionId, id, w, h);
    };
    this.xComponentController.onDestroyed = (id: string): void => {
      viewerSurfaceDestroyed(this.sessionId, id);
    };

    this.surface.setErrorHandler((message: string): void => {
      if (!this.destroyed) {
        emitSessionJsonEvent(this.sessionId, serializeViewerErrorEvent(message));
      }
    });

    this.controlsHandle = viewerAttachControls(
      this.sessionId,
      this.surface,
      this.snapshotJson(),
      (actionJson: string): void => {
        if (!this.destroyed) {
          this.dispatchAction(actionJson);
        }
      },
    );

    this.bindWindowMetrics();
    setBridgeBackHandler(this.bridgeId, this.onBackPressCallback);

    this.unsubscribeUi = subscribeSessionUiEnvelope(this.sessionId, (next: ViewerUiEnvelope): void => {
      this.applyUiState(next);
    });
  }

  aboutToDisappear(): void {
    if (this.destroyed) {
      return;
    }
    clearBridgeBackHandler(this.bridgeId, this.onBackPressCallback);
    if (this.unsubscribeUi) {
      this.unsubscribeUi();
      this.unsubscribeUi = null;
    }
    if (!isBridgeFullscreenPresented(this.bridgeId)) {
      this.restoreHostWindowState();
    }
    this.unbindWindowMetrics();
    this.releaseInput(false);
    this.destroyed = true;
    if (this.controlsHandle !== 0) {
      viewerDetachControls(this.controlsHandle);
      this.controlsHandle = 0;
    }
    this.surface.dispose();
  }

  private syncKeyboardAvoidMode(): void {
    try {
      this.getUIContext().setKeyboardAvoidMode(
        this.inDrawer ? KeyboardAvoidMode.OFFSET : KeyboardAvoidMode.NONE,
      );
    } catch {
      // Optional on older runtimes.
    }
  }

  private restoreHostWindowState(): void {
    try {
      this.getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.OFFSET);
    } catch {
      // Ignore on unsupported runtimes.
    }
    if (deviceInfo.deviceType !== '2in1') {
      const win = this.mainWindow;
      if (win) {
        try {
          win.setWindowSystemBarEnable(['status', 'navigation']).catch((): void => {});
        } catch {}
      }
    }
  }

  private bindWindowMetrics(): void {
    const host = this.getUIContext().getHostContext() as common.UIAbilityContext | undefined;
    const stage = host?.windowStage;
    if (!stage) {
      return;
    }
    stage.getMainWindow()
      .then((win: window.Window): void => {
        if (this.destroyed) {
          return;
        }
        this.mainWindow = win;
        try {
          win.on('avoidAreaChange', this.onAvoidAreaChange);
        } catch {}
        try {
          win.on('keyboardHeightChange', this.onKeyboardHeightChange);
        } catch {}
        this.applyWindowFullscreen(!this.inDrawer && this.fullscreen);
        this.refreshWindowInsets();
      })
      .catch((): void => {});
  }

  private unbindWindowMetrics(): void {
    const win = this.mainWindow;
    this.mainWindow = null;
    if (!win) {
      return;
    }
    try {
      win.off('avoidAreaChange', this.onAvoidAreaChange);
    } catch {}
    try {
      win.off('keyboardHeightChange', this.onKeyboardHeightChange);
    } catch {}
  }

  private refreshWindowInsets(): void {
    const win = this.mainWindow;
    if (!win || this.destroyed) {
      return;
    }
    const uiCtx = this.getUIContext();
    let leftPx = 0;
    let topPx = 0;
    let rightPx = 0;
    let bottomBarsPx = 0;
    let keyboardPx = 0;
    const barTypes: Array<window.AvoidAreaType> = [
      window.AvoidAreaType.TYPE_SYSTEM,
      window.AvoidAreaType.TYPE_CUTOUT,
      window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR,
    ];
    for (let i = 0; i < barTypes.length; i++) {
      try {
        const area = win.getWindowAvoidArea(barTypes[i]);
        if (area.visible) {
          leftPx = Math.max(leftPx, area.leftRect.width);
          topPx = Math.max(topPx, area.topRect.height);
          rightPx = Math.max(rightPx, area.rightRect.width);
          bottomBarsPx = Math.max(bottomBarsPx, area.bottomRect.height);
        }
      } catch {
        // Ignore unsupported avoid-area category on desktop/emulator.
      }
    }
    try {
      const kbArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_KEYBOARD);
      if (kbArea.visible) {
        keyboardPx = kbArea.bottomRect.height;
      }
    } catch {
      keyboardPx = 0;
    }
    const remoteImePx = (this.keyboardOpen || this.imeFocused) ? keyboardPx : 0;
    const topVp = uiCtx.px2vp(topPx);

    if (this.inDrawer) {
      this.insets = [
        uiCtx.px2vp(leftPx),
        0,
        uiCtx.px2vp(rightPx),
        remoteImePx > 0 ? 0 : uiCtx.px2vp(bottomBarsPx),
      ];
    } else {
      this.insets = [
        uiCtx.px2vp(leftPx),
        topVp,
        uiCtx.px2vp(rightPx),
        uiCtx.px2vp(Math.max(bottomBarsPx, remoteImePx)),
      ];
    }
    this.publishControls();
  }

  private applyUiState(next: ViewerUiEnvelope): void {
    if (this.destroyed) {
      return;
    }
    const wasEnabled = this.input.enabled;
    const displayChanged = next.displayId !== this.ui.displayId;
    this.ui = next;
    this.input.pasteCode = (next.platform === 'darwin' || next.platform === 'macos') ? 'MetaLeft' : 'ControlLeft';
    if (this.input.pasteCode === 'MetaLeft') {
      this.input.pasteShift = false;
    }
    this.dispatchAction(serializeSessionChangedAction(wasEnabled, displayChanged));
  }

  private isInputAvailable(): boolean {
    return this.ui.status === 'connected' && this.ui.control && this.ui.inputReady;
  }

  private snapshotJson(): string {
    const beforeDrag = this.relativeMouseBeforeDrag === null ? 'null' : `${this.relativeMouseBeforeDrag}`;
    return `{"ui":${this.ui.rawJson},"mobile":true,"paused":${this.paused},"reverseScroll":${this.reverseScroll},"clipboardSharing":${this.clipboardSharing},"fullscreen":${this.fullscreen},"canDrawer":${this.canDrawer},"drawer":${this.inDrawer},"dark":${this.ui.dark},"pinchZoom":${this.pinchZoom},"relativeMouse":${this.relativeMouse},"relativeMouseBeforeDrag":${beforeDrag},"keyboardOpen":${this.keyboardOpen},"inputSecure":${this.input.secure},"pasteShift":${this.input.pasteShift},"dragging":${this.dragging},"modifiers":${JSON.stringify(this.input.modifiers)},"insets":${JSON.stringify(this.insets)}}`;
  }

  private publishControls(): void {
    if (!this.destroyed && this.controlsHandle !== 0) {
      try {
        viewerUpdateControls(this.controlsHandle, this.snapshotJson());
      } catch {
        // Ignore transient teardown race.
      }
    }
  }

  private dispatchAction(actionJson: string): void {
    if (this.destroyed) {
      return;
    }
    let effects: Array<ParsedControlEffect> = [];
    try {
      effects = parseControlEffectsJson(viewerControlEffects(this.snapshotJson(), actionJson));
    } catch {
      return;
    }
    for (let i = 0; i < effects.length; i++) {
      this.executeEffect(effects[i]);
    }
    this.input.enabled = this.isInputAvailable() && !this.paused;
    this.publishControls();
  }

  private executeEffect(effect: ParsedControlEffect): void {
    const kind = effect.type;
    if (kind === 'release') {
      this.releaseInput(effect.boolValue);
      return;
    }
    if (kind === 'paused') {
      this.paused = effect.boolValue;
      viewerSendCommand(this.sessionId, serializePauseInputCommand(this.paused));
      return;
    }
    if (kind === 'relativeMouse') {
      this.relativeMouse = effect.boolValue;
      return;
    }
    if (kind === 'relativeMouseBeforeDrag') {
      this.relativeMouseBeforeDrag = effect.optionalBool;
      return;
    }
    if (kind === 'dragButton') {
      this.dragging = effect.boolValue;
      viewerSendTouch(this.sessionId, this.dragging ? 11 : 12, 0, 0, 0, 0);
      return;
    }
    if (kind === 'resetPointer') {
      viewerSendTouch(this.sessionId, 14, 0, 0, 0, 0);
      return;
    }
    if (kind === 'modifiers') {
      this.input.setModifiers(effect.modifiers);
      return;
    }
    if (kind === 'chord') {
      this.resetLocalPointerAndKeyHolds(false);
      this.dragging = false;
      this.relativeMouseBeforeDrag = null;
      if (this.input.enabled && effect.chordCodes.length > 0) {
        if (effect.chordCodes.includes('KeyV') || effect.chordCodes.includes('Insert')) {
          this.syncLocalClipboardToRemote(false);
        }
        viewerSendChord(this.sessionId, effect.chordCodes);
      }
      return;
    }
    if (kind === 'text') {
      this.input.commitText(effect.stringValue);
      return;
    }
    if (kind === 'fullscreen') {
      this.fullscreen = effect.boolValue;
      this.applyWindowFullscreen(!this.inDrawer && this.fullscreen);
      return;
    }
    if (kind === 'drawer') {
      toggleBridgeSessionDrawer(this.bridgeId, this.sessionId, effect.boolValue);
      return;
    }
    if (kind === 'keyboard') {
      this.setSoftKeyboardOpen(effect.boolValue);
      return;
    }
    if (kind === 'keyboardSecure') {
      this.input.secure = effect.boolValue;
      this.inputSecure = effect.boolValue;
      return;
    }
    if (kind === 'pasteShift') {
      this.input.pasteShift = effect.boolValue;
      return;
    }
    if (kind === 'reverseScroll') {
      this.reverseScroll = effect.boolValue;
      return;
    }
    if (kind === 'clipboardSharing') {
      this.clipboardSharing = effect.boolValue;
      setSessionClipboardSharingEnabled(this.sessionId, this.clipboardSharing);
      return;
    }
    if (kind === 'syncClipboard') {
      this.syncLocalClipboardToRemote(true);
      return;
    }
    if (kind === 'pinchZoom') {
      this.pinchZoom = effect.boolValue;
      return;
    }
    if (kind === 'resetZoom') {
      viewerSendTouch(this.sessionId, 17, 0, 0, 0, 0);
      return;
    }
    if (kind === 'secureAttention') {
      if (this.input.enabled) {
        viewerSendCommand(this.sessionId, '{"type":"input","event":{"type":"secureAttention"}}');
      }
      return;
    }
    if (kind === 'emit') {
      if (effect.emitJson !== null) {
        emitSessionJsonEvent(this.sessionId, effect.emitJson);
      }
      return;
    }
    if (kind === 'close') {
      this.requestCloseAndFinish();
    }
  }

  private applyWindowFullscreen(enable: boolean): void {
    const win = this.mainWindow;
    if (!win) {
      return;
    }
    try {
      if (deviceInfo.deviceType === '2in1') {
        if (enable) {
          win.maximize().catch((): void => {});
        } else {
          win.recover().catch((): void => {});
        }
      } else {
        win.setWindowLayoutFullScreen(true).catch((): void => {});
        win.setWindowSystemBarEnable(enable ? [] : ['status', 'navigation']).catch((): void => {});
      }
    } catch {
      // Ignore on unsupported window managers.
    }
  }

  private setSoftKeyboardOpen(open: boolean): void {
    this.keyboardOpen = open;
    if (!open) {
      this.focusVideoSurface();
    }
  }

  private focusVideoSurface(): void {
    try {
      this.getUIContext().getFocusController().requestFocus('deskfleet_viewer');
    } catch {}
  }

  private resetImeBuffer(): void {
    this.suppressImeChange = true;
    this.imeComposing = false;
    this.imeBuffer = IME_SENTINEL;
    this.suppressImeChange = false;
  }

  private syncLocalClipboardToRemote(force: boolean): void {
    if (!this.input.enabled || (!force && !this.clipboardSharing)) {
      return;
    }
    try {
      pasteboard.getSystemPasteboard().getData()
        .then((data: pasteboard.PasteData): void => {
          const text = data.getPrimaryText();
          if (typeof text === 'string' && text.length > 0 && !this.destroyed) {
            viewerSendCommand(this.sessionId, serializeClipboardCommand(text));
          }
        })
        .catch((): void => {});
    } catch {
      // Ignore pasteboard permission/availability errors.
    }
  }

  private resetLocalPointerAndKeyHolds(preserveModifiers: boolean): void {
    if (this.heldMouseMask !== 0) {
      this.heldMouseMask = 0;
      viewerSendPointer(this.sessionId, 3, 0, 0, 0);
    }
    viewerResetTouch(this.sessionId);
    this.input.clearHolds(preserveModifiers);
  }

  private releaseInput(preserveModifiers: boolean): void {
    this.resetLocalPointerAndKeyHolds(preserveModifiers);
    if (this.dragging) {
      this.dragging = false;
      this.relativeMouseBeforeDrag = null;
      viewerSendTouch(this.sessionId, 12, 0, 0, 0, 0);
    }
    this.remoteTouchActive = false;
    viewerSendCommand(this.sessionId, '{"type":"input","event":{"type":"releaseAll"}}');
  }

  private handleBackPress(): boolean {
    if (this.surface.onBackPress()) {
      return true;
    }
    if (this.keyboardOpen || this.imeFocused) {
      this.keyboardOpen = false;
      this.dispatchAction('{"type":"keyboardHidden"}');
      this.focusVideoSurface();
      return true;
    }
    if (this.inDrawer) {
      return false;
    }
    this.requestCloseAndFinish();
    return true;
  }

  private requestCloseAndFinish(): void {
    this.releaseInput(false);
    if (!this.closeSent) {
      this.closeSent = true;
      viewerSendTouch(this.sessionId, 7, 0, 0, 0, 0);
    }
    closeBridgeSession(this.bridgeId, this.sessionId);
  }

  private handleImeTextChange(next: string, previewText?: PreviewText): void {
    if (this.suppressImeChange) {
      return;
    }
    const preview = previewText !== undefined ? previewText.value : '';
    if (preview.length > 0) {
      // Keep CJK preedit in the native field; rewriting imeBuffer would abort composition.
      this.imeComposing = true;
      return;
    }
    this.imeComposing = false;
    if (next === IME_SENTINEL) {
      return;
    }
    if (next.length === 0) {
      this.input.stroke('Backspace');
      this.publishControls();
      this.resetImeBuffer();
      return;
    }
    const added = next.startsWith(IME_SENTINEL) ? next.slice(IME_SENTINEL.length) : next;
    if (added.length > 0) {
      this.input.commitText(added);
      this.publishControls();
    }
    this.resetImeBuffer();
  }

  private handleHardwareKeyEvent(event: KeyEvent): void {
    if (!this.input.enabled || this.destroyed) {
      return;
    }
    if (this.keyboardOpen || (!this.imeFocused && this.controlsHandle !== 0 && viewerControlsOwnFocus(this.controlsHandle))) {
      return;
    }
    const domCode = mapOhosKeyCodeToDomCode(event.keyCode);
    if (domCode !== null && this.input.hardwareKey(domCode, event.type === KeyType.Down)) {
      this.publishControls();
    }
  }

  private mouseButtonBit(btn: MouseButton): number {
    if (btn === MouseButton.Left) return 1;
    if (btn === MouseButton.Right) return 2;
    if (btn === MouseButton.Middle) return 4;
    return 0;
  }

  private handleMouseEvent(event: MouseEvent): void {
    if (this.heldMouseMask === 0 && this.controlsHandle !== 0 && viewerControlsHit(this.controlsHandle, event.x, event.y)) {
      return;
    }
    const pxX = this.getUIContext().vp2px(event.x);
    const pxY = this.getUIContext().vp2px(event.y);
    const bit = this.mouseButtonBit(event.button);

    if (event.action === MouseAction.Press && bit !== 0) {
      if (this.input.enabled && !this.keyboardOpen && !this.imeFocused) {
        this.focusVideoSurface();
      }
      const wasEmpty = this.heldMouseMask === 0;
      this.heldMouseMask = this.heldMouseMask | bit;
      viewerSendPointer(this.sessionId, wasEmpty ? 1 : 2, this.heldMouseMask, pxX, pxY);
      return;
    }
    if (event.action === MouseAction.Release && bit !== 0) {
      this.heldMouseMask = this.heldMouseMask & (~bit);
      viewerSendPointer(this.sessionId, this.heldMouseMask === 0 ? 3 : 2, this.heldMouseMask, pxX, pxY);
      return;
    }
    if (event.action === MouseAction.Move) {
      viewerSendPointer(this.sessionId, this.heldMouseMask !== 0 ? 2 : 0, this.heldMouseMask, pxX, pxY);
    }
  }

  private handleAxisEvent(event: AxisEvent): void {
    if (this.controlsHandle !== 0 && viewerControlsHit(this.controlsHandle, event.x, event.y)) {
      return;
    }
    if (!this.input.enabled) {
      return;
    }
    const scale = this.reverseScroll ? -12 : 12;
    const dx = event.getHorizontalAxisValue() * scale;
    const dy = event.getVerticalAxisValue() * scale;
    if (dx !== 0 || dy !== 0) {
      const uiCtx = this.getUIContext();
      viewerSendTouch(this.sessionId, 5, uiCtx.vp2px(event.x), uiCtx.vp2px(event.y), dx, dy);
    }
  }

  private handleTouchEvent(event: TouchEvent): void {
    if (this.ui.status !== 'connected') {
      return;
    }
    // Only block a new gesture that starts on controls. Mid-gesture moves that
    // cross the toolbar must keep feeding the remote touch state machine.
    if (this.controlsHandle !== 0 && !this.remoteTouchActive) {
      const hitTouch = event.touches.length > 0 ? event.touches[0]
        : (event.changedTouches.length > 0 ? event.changedTouches[0] : undefined);
      if (hitTouch && viewerControlsHit(this.controlsHandle, hitTouch.x, hitTouch.y)) {
        return;
      }
    }
    const uiCtx = this.getUIContext();
    const cancelled = event.type === TouchType.Cancel;
    if (event.type === TouchType.Down && this.input.enabled && !this.keyboardOpen && !this.imeFocused) {
      this.focusVideoSurface();
    }
    let count = 0;
    let id0 = 0; let x0 = 0; let y0 = 0;
    let id1 = 0; let x1 = 0; let y1 = 0;
    let id2 = 0; let x2 = 0; let y2 = 0;
    if (!cancelled) {
      for (let i = 0; i < event.touches.length && count < 3; i++) {
        const t = event.touches[i];
        if (!t || t.type === TouchType.Up || t.type === TouchType.Cancel) {
          continue;
        }
        const pxX = uiCtx.vp2px(t.x);
        const pxY = uiCtx.vp2px(t.y);
        if (count === 0) {
          id0 = t.id; x0 = pxX; y0 = pxY;
        } else if (count === 1) {
          id1 = t.id; x1 = pxX; y1 = pxY;
        } else {
          id2 = t.id; x2 = pxX; y2 = pxY;
        }
        count++;
      }
    }
    if (this.dragging && (count >= 2 || cancelled)) {
      this.dragging = false;
      this.relativeMouseBeforeDrag = null;
      viewerSendTouch(this.sessionId, 12, 0, 0, 0, 0);
      this.publishControls();
    }
    const flags = (this.relativeMouse ? 1 : 0)
      | (this.reverseScroll ? 2 : 0)
      | (this.pinchZoom ? 4 : 0)
      | (this.dragging ? 8 : 0);
    viewerSendTouchFrame(this.sessionId, cancelled, flags, uiCtx.vp2px(1), count, id0, x0, y0, id1, x1, y1, id2, x2, y2);
    this.remoteTouchActive = count > 0 && !cancelled;
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      TextInput({ text: this.imeBuffer })
        .id('deskfleet_hidden_ime')
        .type(this.inputSecure ? InputType.Password : InputType.Normal)
        .width(1)
        .height(1)
        .opacity(0)
        .enableKeyboardOnFocus(true)
        .onFocus((): void => {
          this.imeFocused = true;
          this.refreshWindowInsets();
        })
        .onBlur((): void => {
          this.imeFocused = false;
          this.imeComposing = false;
          this.refreshWindowInsets();
        })
        .onChange((val: string, previewText?: PreviewText): void => {
          this.handleImeTextChange(val, previewText);
        })
        .onSubmit((): void => {
          this.input.stroke('Enter');
          this.publishControls();
        })

      XComponent({
        id: 'deskfleet_viewer',
        type: XComponentType.SURFACE,
        controller: this.xComponentController,
      })
        .width('100%')
        .height('100%')
        .backgroundColor('#050A20')
        .focusable(true)
        .defaultFocus(true)
        .onKeyEvent((event: KeyEvent): void => {
          this.handleHardwareKeyEvent(event);
        })
        .onTouch((event: TouchEvent): void => {
          this.handleTouchEvent(event);
        })
        .gesture(
          // Claim single-finger drags on the video surface so bindSheet's pull-down gesture
          // only triggers from the sheet's drag bar, not while dragging inside the remote desktop.
          PanGesture({ fingers: 1, direction: PanDirection.All, distance: 1 }),
        )

      ContentSlot(this.surface.content)
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#050A20')
    .onMouse((event: MouseEvent): void => {
      this.handleMouseEvent(event);
    })
    .onAxisEvent((event: AxisEvent): void => {
      this.handleAxisEvent(event);
    })
  }
}
