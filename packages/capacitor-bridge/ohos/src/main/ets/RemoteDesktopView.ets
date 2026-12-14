import { common } from '@kit.AbilityKit';
import { KeyboardAvoidMode, window } from '@kit.ArkUI';
import { deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import {
  viewerAttachControls,
  viewerControlEffects,
  viewerControlsHit,
  viewerControlsOwnFocus,
  viewerDetachControls,
  viewerDismissPanel,
  viewerDragToolbar,
  viewerSendChord,
  viewerSendCommand,
  viewerSendPointer,
  viewerSendSequence,
  viewerSendTouch,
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
  createDefaultViewerUiEnvelope,
  emitViewerJsonEvent,
  mapOhosKeyCodeToDomCode,
  requestCloseRemoteDesktopAbility,
  serializeInputWheelCommand,
  setClipboardSharingEnabled,
  setRemoteDesktopBackHandler,
  subscribeViewerUiEnvelope,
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
  @State private imeBuffer: string = IME_SENTINEL;
  private surface: NshSurface = new NshSurface(this.getUIContext(), { passThroughTouches: true });
  private xComponentController: DesktopSurfaceController = new DesktopSurfaceController();
  private input: OhosRemoteDesktopInput = new OhosRemoteDesktopInput(
    (cmd: string): void => {
      viewerSendCommand(cmd);
    },
    (seq: string): void => {
      viewerSendSequence(seq);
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

  private paused: boolean = false;
  private relativeMouse: boolean = false;
  private reverseScroll: boolean = false;
  private clipboardSharing: boolean = true;
  private dragging: boolean = false;
  private pinchZoom: boolean = true;
  private fullscreen: boolean = deviceInfo.deviceType !== '2in1';
  private hackerOpen: boolean = false;
  private imeFocused: boolean = false;
  private imeVisible: boolean = false;
  private suppressImeChange: boolean = false;

  private viewportW: number = 960;
  private viewportH: number = 640;
  private insets: Array<number> = [0, 0, 0, 0];

  private heldMouseMask: number = 0;
  private activeTouchX: number = 0;
  private activeTouchY: number = 0;
  private activeTouchMoved: boolean = false;
  private activeTouchMulti: boolean = false;
  private prevPinchScale: number = 1.0;
  private prevDragOffsetX: number = 0;
  private prevDragOffsetY: number = 0;

  private readonly onAvoidAreaChange = (_opts: window.AvoidAreaOptions): void => {
    this.refreshWindowInsets();
  };

  private readonly onKeyboardHeightChange = (heightPx: number): void => {
    const wasVisible = this.imeVisible;
    this.imeVisible = heightPx > 0;
    if (wasVisible && !this.imeVisible && this.imeFocused) {
      this.focusVideoSurface();
    }
    this.refreshWindowInsets();
  };

  aboutToAppear(): void {
    try {
      this.getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.NONE);
    } catch {
      // Optional on older runtimes.
    }

    this.xComponentController.onCreated = (id: string, w: number, h: number): void => {
      try {
        viewerSurfaceCreated(id, w, h);
      } catch (e) {
        const err = e as Error;
        emitViewerJsonEvent(serializeViewerErrorEvent(err.message ?? String(e)));
      }
    };
    this.xComponentController.onChanged = (id: string, w: number, h: number): void => {
      viewerSurfaceChanged(id, w, h);
    };
    this.xComponentController.onDestroyed = (id: string): void => {
      viewerSurfaceDestroyed(id);
    };

    this.surface.setErrorHandler((message: string): void => {
      if (!this.destroyed) {
        emitViewerJsonEvent(serializeViewerErrorEvent(message));
      }
    });

    this.controlsHandle = viewerAttachControls(
      this.surface,
      this.snapshotJson(),
      (actionJson: string): void => {
        if (!this.destroyed) {
          this.dispatchAction(actionJson);
        }
      },
    );

    this.bindWindowMetrics();
    setRemoteDesktopBackHandler((): boolean => this.handleBackPress());

    this.unsubscribeUi = subscribeViewerUiEnvelope((next: ViewerUiEnvelope): void => {
      this.applyUiState(next);
    });
  }

  aboutToDisappear(): void {
    if (this.destroyed) {
      return;
    }
    setRemoteDesktopBackHandler(null);
    if (this.unsubscribeUi) {
      this.unsubscribeUi();
      this.unsubscribeUi = null;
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
    let bottomPx = 0;
    const types: Array<window.AvoidAreaType> = [
      window.AvoidAreaType.TYPE_SYSTEM,
      window.AvoidAreaType.TYPE_CUTOUT,
      window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR,
      window.AvoidAreaType.TYPE_KEYBOARD,
    ];
    for (let i = 0; i < types.length; i++) {
      try {
        const area = win.getWindowAvoidArea(types[i]);
        if (area.visible) {
          leftPx = Math.max(leftPx, area.leftRect.width);
          topPx = Math.max(topPx, area.topRect.height);
          rightPx = Math.max(rightPx, area.rightRect.width);
          bottomPx = Math.max(bottomPx, area.bottomRect.height);
        }
      } catch {
        // Ignore unsupported avoid-area category on desktop/emulator.
      }
    }
    this.insets = [
      uiCtx.px2vp(leftPx),
      uiCtx.px2vp(topPx),
      uiCtx.px2vp(rightPx),
      uiCtx.px2vp(bottomPx),
    ];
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
    return `{"ui":${this.ui.rawJson},"mobile":true,"paused":${this.paused},"reverseScroll":${this.reverseScroll},"clipboardSharing":${this.clipboardSharing},"fullscreen":${this.fullscreen},"dark":${this.ui.dark},"pinchZoom":${this.pinchZoom},"relativeMouse":${this.relativeMouse},"keyboardOpen":${this.imeVisible || this.imeFocused},"hackerOpen":${this.hackerOpen},"pasteShift":${this.input.pasteShift},"dragging":${this.dragging},"modifiers":${JSON.stringify(this.input.modifiers)},"viewport":[${this.viewportW},${this.viewportH}],"insets":${JSON.stringify(this.insets)}}`;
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
      viewerSendCommand(serializePauseInputCommand(this.paused));
      return;
    }
    if (kind === 'relativeMouse') {
      this.relativeMouse = effect.boolValue;
      return;
    }
    if (kind === 'dragButton') {
      this.dragging = effect.boolValue;
      viewerSendTouch(this.dragging ? 11 : 12, 0, 0, 0, 0);
      return;
    }
    if (kind === 'resetPointer') {
      viewerSendTouch(14, 0, 0, 0, 0);
      return;
    }
    if (kind === 'hackerOpen') {
      this.hackerOpen = effect.boolValue;
      return;
    }
    if (kind === 'modifiers') {
      this.input.setModifiers(effect.modifiers);
      return;
    }
    if (kind === 'chord') {
      this.resetLocalPointerAndKeyHolds(false);
      this.dragging = false;
      if (this.input.enabled && effect.chordCodes.length > 0) {
        if (effect.chordCodes.includes('KeyV') || effect.chordCodes.includes('Insert')) {
          this.syncLocalClipboardToRemote(false);
        }
        viewerSendChord(effect.chordCodes);
      }
      return;
    }
    if (kind === 'fullscreen') {
      this.fullscreen = effect.boolValue;
      this.applyWindowFullscreen(this.fullscreen);
      return;
    }
    if (kind === 'keyboard') {
      this.setSoftKeyboardOpen(effect.boolValue);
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
      setClipboardSharingEnabled(this.clipboardSharing);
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
      viewerSendTouch(17, 0, 0, 0, 0);
      return;
    }
    if (kind === 'secureAttention') {
      if (this.input.enabled) {
        viewerSendCommand('{"type":"input","event":{"type":"secureAttention"}}');
      }
      return;
    }
    if (kind === 'emit') {
      if (effect.emitJson !== null) {
        emitViewerJsonEvent(effect.emitJson);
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
    if (open) {
      this.resetImeBuffer();
      try {
        this.getUIContext().getFocusController().requestFocus('deskfleet_hidden_ime');
      } catch {}
    } else {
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
            viewerSendCommand(serializeClipboardCommand(text));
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
      viewerSendPointer(3, 0, 0, 0);
    }
    this.activeTouchMoved = false;
    this.activeTouchMulti = false;
    this.input.clearHolds(preserveModifiers);
  }

  private releaseInput(preserveModifiers: boolean): void {
    this.resetLocalPointerAndKeyHolds(preserveModifiers);
    if (this.dragging) {
      this.dragging = false;
      viewerSendTouch(12, 0, 0, 0, 0);
    }
    viewerSendCommand('{"type":"input","event":{"type":"releaseAll"}}');
  }

  private handleBackPress(): boolean {
    if (this.imeVisible || this.imeFocused) {
      this.focusVideoSurface();
      return true;
    }
    if (this.hackerOpen) {
      this.hackerOpen = false;
      this.input.clearModifiers();
      this.publishControls();
      return true;
    }
    if (this.controlsHandle !== 0 && viewerDismissPanel(this.controlsHandle)) {
      return true;
    }
    this.requestCloseAndFinish();
    return true;
  }

  private requestCloseAndFinish(): void {
    this.releaseInput(false);
    if (!this.closeSent) {
      this.closeSent = true;
      viewerSendTouch(7, 0, 0, 0, 0);
    }
    requestCloseRemoteDesktopAbility();
  }

  private handleImeTextChange(next: string): void {
    if (this.suppressImeChange || next === IME_SENTINEL) {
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
    if (!this.imeFocused && this.controlsHandle !== 0 && viewerControlsOwnFocus(this.controlsHandle)) {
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
    if (this.heldMouseMask === 0 && this.controlsHandle !== 0 && viewerControlsHit(this.controlsHandle, event.x, event.y, false)) {
      return;
    }
    const pxX = this.getUIContext().vp2px(event.x);
    const pxY = this.getUIContext().vp2px(event.y);
    const bit = this.mouseButtonBit(event.button);

    if (event.action === MouseAction.Press && bit !== 0) {
      if (this.input.enabled && !this.imeFocused && this.controlsHandle !== 0) {
        viewerDismissPanel(this.controlsHandle);
        this.focusVideoSurface();
      }
      const wasEmpty = this.heldMouseMask === 0;
      this.heldMouseMask = this.heldMouseMask | bit;
      viewerSendPointer(wasEmpty ? 1 : 2, this.heldMouseMask, pxX, pxY);
      return;
    }
    if (event.action === MouseAction.Release && bit !== 0) {
      this.heldMouseMask = this.heldMouseMask & (~bit);
      viewerSendPointer(this.heldMouseMask === 0 ? 3 : 2, this.heldMouseMask, pxX, pxY);
      return;
    }
    if (event.action === MouseAction.Move) {
      viewerSendPointer(this.heldMouseMask !== 0 ? 2 : 0, this.heldMouseMask, pxX, pxY);
    }
  }

  private handleAxisEvent(event: AxisEvent): void {
    if (this.controlsHandle !== 0 && viewerControlsHit(this.controlsHandle, event.x, event.y, false)) {
      return;
    }
    if (!this.input.enabled) {
      return;
    }
    const scale = this.reverseScroll ? -12 : 12;
    const dx = event.getHorizontalAxisValue() * scale;
    const dy = event.getVerticalAxisValue() * scale;
    if (dx !== 0 || dy !== 0) {
      viewerSendCommand(serializeInputWheelCommand(dx, dy));
    }
  }

  private handleTouchEvent(event: TouchEvent): void {
    if (event.touches.length > 1) {
      this.activeTouchMulti = true;
      return;
    }
    if (event.touches.length === 0) {
      return;
    }
    const t = event.touches[0];
    const pxX = this.getUIContext().vp2px(t.x);
    const pxY = this.getUIContext().vp2px(t.y);

    if (event.type === TouchType.Down) {
      if (this.input.enabled && !this.imeFocused && this.controlsHandle !== 0) {
        viewerDismissPanel(this.controlsHandle);
        this.focusVideoSurface();
      }
      this.activeTouchX = pxX;
      this.activeTouchY = pxY;
      this.activeTouchMoved = false;
      this.activeTouchMulti = false;
      return;
    }
    if (event.type === TouchType.Move && !this.activeTouchMulti) {
      const dx = pxX - this.activeTouchX;
      const dy = pxY - this.activeTouchY;
      if (!this.activeTouchMoved && Math.hypot(dx, dy) < 6) {
        return;
      }
      if (!this.activeTouchMoved) {
        this.activeTouchMoved = true;
        if (!this.relativeMouse) {
          viewerSendTouch(2, this.activeTouchX, this.activeTouchY, 0, 0);
        }
      }
      viewerSendTouch(this.relativeMouse ? 8 : 3, pxX, pxY, dx, dy);
      this.activeTouchX = pxX;
      this.activeTouchY = pxY;
      return;
    }
    if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
      if (!this.activeTouchMulti) {
        if (this.activeTouchMoved) {
          if (!this.relativeMouse) {
            viewerSendTouch(4, pxX, pxY, 0, 0);
          }
        } else if (event.type === TouchType.Up) {
          if (this.dragging) {
            this.dragging = false;
            viewerSendTouch(12, 0, 0, 0, 0);
            this.publishControls();
          } else {
            viewerSendTouch(this.relativeMouse ? 9 : 0, pxX, pxY, 0, 0);
          }
        }
      }
      this.activeTouchMoved = false;
      this.activeTouchMulti = false;
    }
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      TextInput({ text: this.imeBuffer })
        .id('deskfleet_hidden_ime')
        .width(1)
        .height(1)
        .opacity(0)
        .enableKeyboardOnFocus(true)
        .onFocus((): void => {
          this.imeFocused = true;
          this.publishControls();
        })
        .onBlur((): void => {
          this.imeFocused = false;
          this.publishControls();
        })
        .onChange((val: string): void => {
          this.handleImeTextChange(val);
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
          PinchGesture({ fingers: 2 })
            .onActionStart((): void => {
              this.prevPinchScale = 1.0;
            })
            .onActionUpdate((event: GestureEvent): void => {
              if (this.pinchZoom && event.scale > 0 && this.prevPinchScale > 0) {
                const ratio = event.scale / this.prevPinchScale;
                this.prevPinchScale = event.scale;
                const cx = this.getUIContext().vp2px(event.pinchCenterX);
                const cy = this.getUIContext().vp2px(event.pinchCenterY);
                viewerSendTouch(15, cx, cy, ratio, 0);
              }
            })
            .onActionEnd((): void => {
              if (this.pinchZoom) {
                viewerSendTouch(16, 0, 0, 0, 0);
              }
            }),
        )

      ContentSlot(this.surface.content)
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#050A20')
    .onAreaChange((_oldArea: Area, newArea: Area): void => {
      const w = Number(newArea.width);
      const h = Number(newArea.height);
      if (w > 0 && h > 0 && (w !== this.viewportW || h !== this.viewportH)) {
        this.viewportW = w;
        this.viewportH = h;
        this.publishControls();
      }
    })
    .onMouse((event: MouseEvent): void => {
      this.handleMouseEvent(event);
    })
    .onAxisEvent((event: AxisEvent): void => {
      this.handleAxisEvent(event);
    })
    .priorityGesture(
      PanGesture({ fingers: 1, distance: 3 })
        .onActionStart((event: GestureEvent): void => {
          this.prevDragOffsetX = event.offsetX;
          this.prevDragOffsetY = event.offsetY;
          this.releaseInput(false);
        })
        .onActionUpdate((event: GestureEvent): void => {
          if (this.controlsHandle !== 0) {
            const dx = event.offsetX - this.prevDragOffsetX;
            const dy = event.offsetY - this.prevDragOffsetY;
            this.prevDragOffsetX = event.offsetX;
            this.prevDragOffsetY = event.offsetY;
            viewerDragToolbar(this.controlsHandle, dx, dy);
          }
        }),
    )
    .onGestureJudgeBegin((gestureInfo: GestureInfo, event: BaseGestureEvent): GestureJudgeResult => {
      if (gestureInfo.type === GestureControl.GestureType.PAN_GESTURE) {
        if (this.controlsHandle !== 0 && event.fingerList.length > 0) {
          const finger = event.fingerList[0];
          if (finger && viewerControlsHit(this.controlsHandle, finger.localX, finger.localY, true)) {
            return GestureJudgeResult.CONTINUE;
          }
        }
        return GestureJudgeResult.REJECT;
      }
      return GestureJudgeResult.CONTINUE;
    })
  }
}
