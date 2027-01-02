import inputMethod from "@ohos.inputMethod";

export interface CustomImeWireCommand {
  op: string;
  token?: number;
  nodeId?: number;
  windowId?: number;
  showKeyboard?: boolean;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  abandon?: boolean;
}

export type CustomImeEventCallback = (
  token: number,
  nodeId: number,
  kind: string,
  text: string,
  count: number,
) => void;

/**
 * Bridges HarmonyOS / OpenHarmony's public InputMethodFramework
 * (`@ohos.inputMethod`) to a focused non-native NSH `<View>` that listens
 * with `onTextInput`, enabling CJK/IME composition (`onCompositionChange`),
 * committed IME text (`onTextInput`), candidate window cursor tracking, and
 * soft-keyboard editing keys without competing with native `TextInput` /
 * `TextArea` editors.
 */
export class CustomImeController {
  private readonly controller: inputMethod.InputMethodController;
  private readonly emit: CustomImeEventCallback;
  private generation: number = 0;
  private activeToken: number = 0;
  private activeNodeId: number = 0;
  private activeWindowId: number = 0;
  private attached: boolean = false;
  private attaching: boolean = false;
  private nativeSessionActive: boolean = false;
  private nativeSessionSeq: number = 0;
  private hostActive: boolean = true;
  private nativeEditorFocused: boolean = false;
  private activeAlertInputCount: number = 0;
  private previewText: string = "";
  private listenersBound: boolean = false;
  private lastCursorKey: string = "";
  private lastCursor?: inputMethod.CursorInfo = undefined;
  private closed: boolean = false;

  private boundSetPreview?: (text: string, range: inputMethod.Range) => void = undefined;
  private boundFinishPreview?: () => void = undefined;
  private boundInsertText?: (text: string) => void = undefined;
  private boundDeleteLeft?: (length: number) => void = undefined;
  private boundDeleteRight?: (length: number) => void = undefined;
  private boundSendFunctionKey?: (key: inputMethod.FunctionKey) => void = undefined;
  private boundMoveCursor?: (direction: inputMethod.Direction) => void = undefined;

  private readonly onGetLeftText = (_length: number): string => "";
  private readonly onGetRightText = (_length: number): string => "";
  private readonly onGetTextIndex = (): number => 0;

  constructor(emit: CustomImeEventCallback, controller?: inputMethod.InputMethodController) {
    this.emit = emit;
    this.controller = controller ?? inputMethod.getController();
  }

  private isHostActive(): boolean {
    return this.hostActive;
  }

  setHostActive(active: boolean): void {
    this.hostActive = active;
  }

  private parseToken(raw?: number): number {
    if (raw === undefined || !Number.isFinite(raw)) {
      return 0;
    }
    const token = Math.trunc(raw);
    return token > 0 && token <= Number.MAX_SAFE_INTEGER ? token : 0;
  }

  private isNativeTextOwnerActive(): boolean {
    return this.nativeEditorFocused || this.activeAlertInputCount > 0;
  }

  setNativeEditorFocused(focused: boolean): void {
    this.nativeEditorFocused = focused;
    if (focused) {
      // Yield IMF ownership immediately without calling controller.detach(),
      // so ArkUI's native TextInput / TextArea keeps its own IME session intact.
      this.detach(true, true);
    }
  }

  acquireAlertInput(): () => void {
    this.activeAlertInputCount += 1;
    // Yield IMF ownership before a native input alert opens so its TextInput
    // receives focus and keyboard presentation without racing detach().
    this.detach(true, true);
    let released = false;
    return (): void => {
      if (!released) {
        released = true;
        this.activeAlertInputCount = Math.max(0, this.activeAlertInputCount - 1);
      }
    };
  }

  execute(payload: string): void {
    if (this.closed) {
      return;
    }
    let command: CustomImeWireCommand;
    try {
      command = JSON.parse(payload) as CustomImeWireCommand;
    } catch {
      return;
    }
    if (command.op === "attach") {
      this.attach(command);
    } else if (command.op === "cursor") {
      this.updateCursor(command);
    } else if (command.op === "show") {
      this.showKeyboard(command);
    } else if (command.op === "detach") {
      this.detach(command.abandon === true);
    }
  }

  private buildCursor(command: CustomImeWireCommand): inputMethod.CursorInfo {
    return {
      left: Math.round(command.left ?? 0),
      top: Math.round(command.top ?? 0),
      width: Math.max(1, Math.round(command.width ?? 2)),
      height: Math.max(1, Math.round(command.height ?? 24)),
    };
  }

  private cursorKey(cursor: inputMethod.CursorInfo): string {
    return `${cursor.left},${cursor.top},${cursor.width},${cursor.height}`;
  }

  private bindPreviewListeners(gen: number, token: number, nodeId: number): boolean {
    this.unbindPreviewListeners();
    const capturedGen = gen;
    const capturedToken = token;
    const capturedNodeId = nodeId;
    const onSetPreview = (text: string, range: inputMethod.Range): void => {
      if (
        this.closed ||
        !this.isHostActive() ||
        this.generation !== capturedGen ||
        (!this.attached && !this.attaching) ||
        capturedToken <= 0 ||
        capturedNodeId <= 0
      ) {
        return;
      }
      if (
        this.previewText.length === 0 ||
        !range ||
        typeof range.start !== "number" ||
        typeof range.end !== "number" ||
        !Number.isFinite(range.start) ||
        !Number.isFinite(range.end) ||
        range.start < 0 ||
        range.end < 0
      ) {
        this.previewText = text;
      } else {
        const s = Math.min(this.previewText.length, Math.max(0, Math.trunc(range.start)));
        const e = Math.min(this.previewText.length, Math.max(s, Math.trunc(range.end)));
        this.previewText = this.previewText.slice(0, s) + text + this.previewText.slice(e);
      }
      this.emit(capturedToken, capturedNodeId, "preview", this.previewText, 0);
    };
    const onFinishPreview = (): void => {
      if (
        this.closed ||
        !this.isHostActive() ||
        this.generation !== capturedGen ||
        (!this.attached && !this.attaching) ||
        capturedToken <= 0 ||
        capturedNodeId <= 0
      ) {
        return;
      }
      const committed = this.previewText;
      this.previewText = "";
      this.emit(capturedToken, capturedNodeId, "finish-preview", committed, 0);
    };
    try {
      this.controller.on("setPreviewText", onSetPreview);
      this.boundSetPreview = onSetPreview;
      this.controller.on("finishTextPreview", onFinishPreview);
      this.boundFinishPreview = onFinishPreview;
      return true;
    } catch {
      return false;
    }
  }

  private unbindPreviewListeners(): void {
    const setPreview = this.boundSetPreview;
    this.boundSetPreview = undefined;
    if (setPreview !== undefined) {
      try {
        this.controller.off("setPreviewText", setPreview);
      } catch {}
    }
    const finishPreview = this.boundFinishPreview;
    this.boundFinishPreview = undefined;
    if (finishPreview !== undefined) {
      try {
        this.controller.off("finishTextPreview", finishPreview);
      } catch {}
    }
  }

  private bindPostAttachListeners(gen: number, token: number, nodeId: number): boolean {
    this.unbindPostAttachListeners();
    const capturedGen = gen;
    const capturedToken = token;
    const capturedNodeId = nodeId;
    const isCurrent = (): boolean =>
      !this.closed &&
      this.isHostActive() &&
      this.generation === capturedGen &&
      this.attached &&
      capturedToken > 0 &&
      capturedNodeId > 0;
    const onInsertText = (text: string): void => {
      if (!isCurrent()) {
        return;
      }
      const hadPreview = this.previewText.length > 0;
      this.previewText = "";
      if (text.length > 0 || hadPreview) {
        this.emit(capturedToken, capturedNodeId, "insert", text, 0);
      }
    };
    const onDeleteLeft = (length: number): void => {
      if (!isCurrent() || !Number.isFinite(length)) {
        return;
      }
      const count = Math.min(128, Math.trunc(length));
      if (count > 0) {
        this.emit(capturedToken, capturedNodeId, "delete-left", "", count);
      }
    };
    const onDeleteRight = (length: number): void => {
      if (!isCurrent() || !Number.isFinite(length)) {
        return;
      }
      const count = Math.min(128, Math.trunc(length));
      if (count > 0) {
        this.emit(capturedToken, capturedNodeId, "delete-right", "", count);
      }
    };
    const onSendFunctionKey = (key: inputMethod.FunctionKey): void => {
      if (!isCurrent()) {
        return;
      }
      this.emit(capturedToken, capturedNodeId, "enter", "", key.enterKeyType);
    };
    const onMoveCursor = (direction: inputMethod.Direction): void => {
      if (!isCurrent()) {
        return;
      }
      this.emit(capturedToken, capturedNodeId, "move-cursor", "", direction);
    };
    this.listenersBound = true;
    try {
      this.controller.on("insertText", onInsertText);
      this.boundInsertText = onInsertText;
      this.controller.on("deleteLeft", onDeleteLeft);
      this.boundDeleteLeft = onDeleteLeft;
      this.controller.on("deleteRight", onDeleteRight);
      this.boundDeleteRight = onDeleteRight;
      this.controller.on("sendFunctionKey", onSendFunctionKey);
      this.boundSendFunctionKey = onSendFunctionKey;
      this.controller.on("moveCursor", onMoveCursor);
      this.boundMoveCursor = onMoveCursor;
      this.controller.on("getLeftTextOfCursor", this.onGetLeftText);
      this.controller.on("getRightTextOfCursor", this.onGetRightText);
      this.controller.on("getTextIndexAtCursor", this.onGetTextIndex);
      return true;
    } catch {
      return false;
    }
  }

  private unbindPostAttachListeners(): void {
    if (!this.listenersBound) {
      return;
    }
    this.listenersBound = false;
    const insertText = this.boundInsertText;
    this.boundInsertText = undefined;
    if (insertText !== undefined) {
      try {
        this.controller.off("insertText", insertText);
      } catch {}
    }
    const deleteLeft = this.boundDeleteLeft;
    this.boundDeleteLeft = undefined;
    if (deleteLeft !== undefined) {
      try {
        this.controller.off("deleteLeft", deleteLeft);
      } catch {}
    }
    const deleteRight = this.boundDeleteRight;
    this.boundDeleteRight = undefined;
    if (deleteRight !== undefined) {
      try {
        this.controller.off("deleteRight", deleteRight);
      } catch {}
    }
    const sendFunctionKey = this.boundSendFunctionKey;
    this.boundSendFunctionKey = undefined;
    if (sendFunctionKey !== undefined) {
      try {
        this.controller.off("sendFunctionKey", sendFunctionKey);
      } catch {}
    }
    const moveCursor = this.boundMoveCursor;
    this.boundMoveCursor = undefined;
    if (moveCursor !== undefined) {
      try {
        this.controller.off("moveCursor", moveCursor);
      } catch {}
    }
    try {
      this.controller.off("getLeftTextOfCursor", this.onGetLeftText);
    } catch {}
    try {
      this.controller.off("getRightTextOfCursor", this.onGetRightText);
    } catch {}
    try {
      this.controller.off("getTextIndexAtCursor", this.onGetTextIndex);
    } catch {}
  }

  private detachNativeSession(): void {
    if (this.isNativeTextOwnerActive()) {
      this.nativeSessionSeq += 1;
      this.nativeSessionActive = false;
      return;
    }
    if (!this.nativeSessionActive) {
      return;
    }
    const seq = ++this.nativeSessionSeq;
    try {
      const p = this.controller.detach();
      p.then((): void => {
        if (this.nativeSessionSeq === seq) {
          this.nativeSessionActive = false;
        }
      }).catch((): void => {
        // Keep nativeSessionActive = true so subsequent detach() / close() retries.
      });
    } catch {
      // Synchronous throw: keep nativeSessionActive = true so subsequent detach() / close() retries.
    }
  }

  private attach(command: CustomImeWireCommand): void {
    if (this.closed) {
      return;
    }
    const token = this.parseToken(command.token);
    const nodeId = command.nodeId ?? 0;
    if (token <= 0 || nodeId <= 0) {
      return;
    }
    if (!this.isHostActive() || this.isNativeTextOwnerActive()) {
      this.emit(token, nodeId, "attach-failed", "", 0);
      return;
    }
    const windowId = command.windowId ?? 0;
    const cursor = this.buildCursor(command);
    const key = this.cursorKey(cursor);

    if (
      (this.attached || this.attaching) &&
      this.activeToken === token &&
      this.activeNodeId === nodeId &&
      this.activeWindowId === windowId
    ) {
      this.lastCursor = cursor;
      if (key !== this.lastCursorKey) {
        this.lastCursorKey = key;
        if (this.attached) {
          try {
            this.controller.updateCursor(cursor).catch((): void => {});
          } catch {}
        }
      }
      return;
    }

    const gen = ++this.generation;
    this.unbindPostAttachListeners();
    this.previewText = "";
    this.attached = false;
    this.attaching = true;
    this.activeToken = token;
    this.activeNodeId = nodeId;
    this.activeWindowId = windowId;
    this.lastCursor = cursor;
    this.lastCursorKey = key;

    // Preview callbacks must be subscribed before attach() on HarmonyOS.
    if (!this.bindPreviewListeners(gen, token, nodeId)) {
      this.unbindPreviewListeners();
      this.attaching = false;
      this.attached = false;
      this.activeToken = 0;
      this.activeNodeId = 0;
      this.activeWindowId = 0;
      this.previewText = "";
      this.lastCursorKey = "";
      this.lastCursor = undefined;
      this.detachNativeSession();
      this.emit(token, nodeId, "attach-failed", "", 0);
      return;
    }

    const config: inputMethod.TextConfig = {
      inputAttribute: {
        textInputType: inputMethod.TextInputType.TEXT,
        enterKeyType: inputMethod.EnterKeyType.UNSPECIFIED,
      },
      cursorInfo: cursor,
      selection: { start: 0, end: 0 },
      windowId: windowId > 0 ? windowId : undefined,
    };

    const hadNativeSession = this.nativeSessionActive;
    try {
      this.controller
        .attach(command.showKeyboard === true, config)
        .then((): void => {
          this.nativeSessionSeq += 1;
          this.nativeSessionActive = true;
          if (
            this.closed ||
            !this.isHostActive() ||
            this.generation !== gen ||
            this.isNativeTextOwnerActive()
          ) {
            if (this.generation === gen && !this.isHostActive() && !this.closed) {
              this.attaching = false;
              this.attached = false;
              this.activeToken = 0;
              this.activeNodeId = 0;
              this.activeWindowId = 0;
              this.previewText = "";
              this.lastCursorKey = "";
              this.lastCursor = undefined;
              this.unbindPreviewListeners();
              if (!this.isNativeTextOwnerActive()) {
                this.detachNativeSession();
              } else {
                this.nativeSessionSeq += 1;
                this.nativeSessionActive = false;
              }
              this.emit(token, nodeId, "attach-failed", "", 0);
            } else if (!this.isNativeTextOwnerActive() && this.activeNodeId === 0) {
              // If we were blurred while attach() was in flight (and no native
              // editor or input alert took over), release the newly attached IMF session.
              this.detachNativeSession();
            } else if (this.isNativeTextOwnerActive()) {
              this.nativeSessionSeq += 1;
              this.nativeSessionActive = false;
            }
            return;
          }
          this.attaching = false;
          this.attached = true;
          if (!this.bindPostAttachListeners(gen, token, nodeId)) {
            this.unbindPostAttachListeners();
            this.unbindPreviewListeners();
            this.attaching = false;
            this.attached = false;
            this.activeToken = 0;
            this.activeNodeId = 0;
            this.activeWindowId = 0;
            this.previewText = "";
            this.lastCursorKey = "";
            this.lastCursor = undefined;
            this.detachNativeSession();
            this.emit(token, nodeId, "attach-failed", "", 0);
            return;
          }
          if (this.lastCursor !== undefined && this.lastCursorKey !== key) {
            try {
              this.controller.updateCursor(this.lastCursor).catch((): void => {});
            } catch {}
          }
        })
        .catch((): void => {
          if (this.generation === gen) {
            this.attaching = false;
            this.attached = false;
            this.activeToken = 0;
            this.activeNodeId = 0;
            this.activeWindowId = 0;
            this.previewText = "";
            this.lastCursorKey = "";
            this.lastCursor = undefined;
            this.unbindPreviewListeners();
            if (hadNativeSession) {
              this.detachNativeSession();
            }
            this.emit(token, nodeId, "attach-failed", "", 0);
          }
        });
    } catch {
      if (this.generation === gen) {
        this.attaching = false;
        this.attached = false;
        this.activeToken = 0;
        this.activeNodeId = 0;
        this.activeWindowId = 0;
        this.previewText = "";
        this.lastCursorKey = "";
        this.lastCursor = undefined;
        this.unbindPreviewListeners();
        if (hadNativeSession) {
          this.detachNativeSession();
        }
        this.emit(token, nodeId, "attach-failed", "", 0);
      }
    }
  }

  private updateCursor(command: CustomImeWireCommand): void {
    if (this.closed || (!this.attached && !this.attaching)) {
      return;
    }
    if (
      this.parseToken(command.token) !== this.activeToken ||
      (command.nodeId ?? 0) !== this.activeNodeId
    ) {
      return;
    }
    const cursor = this.buildCursor(command);
    const key = this.cursorKey(cursor);
    if (key === this.lastCursorKey) {
      return;
    }
    this.lastCursor = cursor;
    this.lastCursorKey = key;
    if (this.attached) {
      try {
        this.controller.updateCursor(cursor).catch((): void => {});
      } catch {}
    }
  }

  private showKeyboard(command: CustomImeWireCommand): void {
    if (
      this.closed ||
      !this.isHostActive() ||
      this.isNativeTextOwnerActive() ||
      !this.attached
    ) {
      return;
    }
    if (
      this.parseToken(command.token) !== this.activeToken ||
      (command.nodeId ?? 0) !== this.activeNodeId
    ) {
      return;
    }
    try {
      this.controller.showTextInput().catch((): void => {});
    } catch {}
  }

  detach(abandon: boolean, notifyDetached: boolean = false): void {
    const wasAttached = this.attached;
    const wasActive = this.attached || this.attaching;
    const hadNativeSession = this.nativeSessionActive;
    const prevToken = this.activeToken;
    const prevNodeId = this.activeNodeId;
    this.generation += 1;
    this.attached = false;
    this.attaching = false;
    this.activeToken = 0;
    this.activeNodeId = 0;
    this.activeWindowId = 0;
    this.previewText = "";
    this.lastCursorKey = "";
    this.lastCursor = undefined;
    this.unbindPostAttachListeners();
    this.unbindPreviewListeners();
    if (abandon || this.isNativeTextOwnerActive()) {
      this.nativeSessionSeq += 1;
      this.nativeSessionActive = false;
    } else if (wasAttached || hadNativeSession) {
      this.nativeSessionActive = true;
      this.detachNativeSession();
    }
    if (notifyDetached && wasActive && prevToken > 0 && prevNodeId > 0) {
      this.emit(prevToken, prevNodeId, "attach-failed", "", 0);
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.detach(false);
  }
}
