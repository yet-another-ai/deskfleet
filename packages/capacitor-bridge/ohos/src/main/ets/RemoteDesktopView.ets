import viewer from 'libdeskfleet_viewer.so';
import {
  createDefaultViewerUiSnapshot,
  emitViewerJsonEvent,
  mapOhosKeyCodeToDomCode,
  requestCloseRemoteDesktopAbility,
  serializeInputKeyCommand,
  serializeInputWheelCommand,
  serializeSelectCodecEvent,
  serializeSelectDisplayEvent,
  serializeSetAudioMutedEvent,
  serializeSetControlEvent,
  serializeSimpleViewerEvent,
  serializeTextCommitCommand,
  subscribeViewerUiSnapshot,
  ViewerDisplayOption,
  ViewerUiSnapshot,
} from './ViewerProtocol';

@Component
export struct RemoteDesktopView {
  @State private ui: ViewerUiSnapshot = createDefaultViewerUiSnapshot();
  @State private toolbarCollapsed: boolean = false;
  @State private textBarOpen: boolean = false;
  @State private textDraft: string = '';
  @State private trackpadMode: boolean = false;
  private xComponentController: XComponentController = new XComponentController();
  private unsubscribeUi: (() => void) | null = null;
  private heldMouseMask: number = 0;
  private activeTouchX: number = 0;
  private activeTouchY: number = 0;
  private activeTouchMoved: boolean = false;
  private activeTouchMulti: boolean = false;
  private prevPinchScale: number = 1.0;

  aboutToAppear(): void {
    this.unsubscribeUi = subscribeViewerUiSnapshot((snapshot: ViewerUiSnapshot): void => {
      this.ui = snapshot;
    });
  }

  aboutToDisappear(): void {
    if (this.unsubscribeUi) {
      this.unsubscribeUi();
      this.unsubscribeUi = null;
    }
  }

  private isZh(): boolean {
    return this.ui.locale.toLowerCase().startsWith('zh');
  }

  private statusLabel(): string {
    const codecSuffix = this.ui.codec.length > 0 ? ` · ${this.ui.codec.toUpperCase()}` : '';
    if (this.ui.status === 'connected') {
      return (this.isZh() ? '已连接' : 'Connected') + codecSuffix;
    }
    if (this.ui.status === 'starting') {
      return (this.isZh() ? '正在启动画面...' : 'Starting stream...') + codecSuffix;
    }
    if (this.ui.status === 'error') {
      return this.isZh() ? '连接失败' : 'Connection failed';
    }
    if (this.ui.status === 'disconnected') {
      return this.isZh() ? '已断开' : 'Disconnected';
    }
    return this.isZh() ? '正在连接远程桌面...' : 'Connecting to remote desktop...';
  }

  private mouseButtonBit(btn: MouseButton): number {
    if (btn === MouseButton.Left) return 1;
    if (btn === MouseButton.Right) return 2;
    if (btn === MouseButton.Middle) return 4;
    return 0;
  }

  private handleMouseEvent(event: MouseEvent): void {
    const pxX = this.getUIContext().vp2px(event.x);
    const pxY = this.getUIContext().vp2px(event.y);
    const bit = this.mouseButtonBit(event.button);

    if (event.action === MouseAction.Press && bit !== 0) {
      const wasEmpty = this.heldMouseMask === 0;
      this.heldMouseMask = this.heldMouseMask | bit;
      viewer.viewerSendPointer(wasEmpty ? 1 : 2, this.heldMouseMask, pxX, pxY);
      return;
    }
    if (event.action === MouseAction.Release && bit !== 0) {
      this.heldMouseMask = this.heldMouseMask & (~bit);
      if (this.heldMouseMask === 0) {
        viewer.viewerSendPointer(3, 0, pxX, pxY);
      } else {
        viewer.viewerSendPointer(2, this.heldMouseMask, pxX, pxY);
      }
      return;
    }
    if (event.action === MouseAction.Move) {
      if (this.heldMouseMask !== 0) {
        viewer.viewerSendPointer(2, this.heldMouseMask, pxX, pxY);
      } else {
        viewer.viewerSendPointer(0, 0, pxX, pxY);
      }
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
        if (!this.trackpadMode) {
          viewer.viewerSendTouch(2, this.activeTouchX, this.activeTouchY, 0, 0);
        }
      }
      if (this.trackpadMode) {
        viewer.viewerSendTouch(8, pxX, pxY, dx, dy);
      } else {
        viewer.viewerSendTouch(3, pxX, pxY, dx, dy);
      }
      this.activeTouchX = pxX;
      this.activeTouchY = pxY;
      return;
    }
    if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
      if (!this.activeTouchMulti) {
        if (this.activeTouchMoved) {
          if (!this.trackpadMode) {
            viewer.viewerSendTouch(4, pxX, pxY, 0, 0);
          }
        } else if (event.type === TouchType.Up) {
          viewer.viewerSendTouch(this.trackpadMode ? 9 : 0, pxX, pxY, 0, 0);
        }
      }
      this.activeTouchMoved = false;
      this.activeTouchMulti = false;
    }
  }

  private cycleDisplay(): void {
    if (this.ui.displays.length <= 1) {
      return;
    }
    let idx = 0;
    for (let i = 0; i < this.ui.displays.length; i++) {
      if (this.ui.displays[i].id === this.ui.displayId) {
        idx = (i + 1) % this.ui.displays.length;
        break;
      }
    }
    const next: ViewerDisplayOption = this.ui.displays[idx];
    emitViewerJsonEvent(serializeSelectDisplayEvent(next.id));
  }

  private cycleCodec(): void {
    const choices: Array<string> = ['auto'];
    for (let i = 0; i < this.ui.availableCodecs.length; i++) {
      choices.push(this.ui.availableCodecs[i]);
    }
    let idx = 0;
    for (let i = 0; i < choices.length; i++) {
      if (choices[i] === this.ui.codecPreference) {
        idx = (i + 1) % choices.length;
        break;
      }
    }
    emitViewerJsonEvent(serializeSelectCodecEvent(choices[idx]));
  }

  private commitDraftText(): void {
    if (this.textDraft.length === 0) {
      return;
    }
    viewer.viewerSendCommand(serializeTextCommitCommand(this.textDraft, this.ui.platform));
    this.textDraft = '';
    this.textBarOpen = false;
  }

  private disconnectAndClose(): void {
    emitViewerJsonEvent(serializeSimpleViewerEvent('closeRequested'));
    requestCloseRemoteDesktopAbility();
  }

  build() {
    Stack({ alignContent: Alignment.Top }) {
      XComponent({
        id: 'deskfleet_viewer',
        type: XComponentType.SURFACE,
        libraryname: 'deskfleet_viewer',
        controller: this.xComponentController,
      })
        .width('100%')
        .height('100%')
        .backgroundColor('#050A20')
        .focusable(true)
        .defaultFocus(true)
        .onMouse((event: MouseEvent): void => {
          this.handleMouseEvent(event);
        })
        .onAxisEvent((event: AxisEvent): void => {
          const dx = event.getHorizontalAxisValue() * 12;
          const dy = event.getVerticalAxisValue() * 12;
          if (dx !== 0 || dy !== 0) {
            viewer.viewerSendCommand(serializeInputWheelCommand(dx, dy));
          }
        })
        .onKeyEvent((event: KeyEvent): void => {
          const domCode = mapOhosKeyCodeToDomCode(event.keyCode);
          if (domCode !== null) {
            const pressed = event.type === KeyType.Down;
            viewer.viewerSendCommand(serializeInputKeyCommand(domCode, pressed, false));
          }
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
              if (event.scale > 0 && this.prevPinchScale > 0) {
                const ratio = event.scale / this.prevPinchScale;
                this.prevPinchScale = event.scale;
                const cx = this.getUIContext().vp2px(event.pinchCenterX);
                const cy = this.getUIContext().vp2px(event.pinchCenterY);
                viewer.viewerSendTouch(15, cx, cy, ratio, 0);
              }
            })
            .onActionEnd((): void => {
              viewer.viewerSendTouch(16, 0, 0, 0, 0);
            }),
        )

      if (this.ui.status !== 'connected') {
        Column({ space: 14 }) {
          Text(this.ui.title)
            .fontSize(17)
            .fontWeight(FontWeight.Medium)
            .fontColor('#E7E9EF')
          Text(this.statusLabel())
            .fontSize(14)
            .fontColor('#A3A9B7')
          if (this.ui.error.length > 0) {
            Text(this.ui.error)
              .fontSize(13)
              .fontColor('#F47C71')
              .textAlign(TextAlign.Center)
          }
          Row({ space: 12 }) {
            if (this.ui.status === 'error' || this.ui.status === 'disconnected') {
              Button(this.isZh() ? '重新连接' : 'Reconnect')
                .height(36)
                .backgroundColor('#4A5BD4')
                .fontColor('#FFFFFF')
                .fontSize(13)
                .onClick((): void => {
                  emitViewerJsonEvent(serializeSimpleViewerEvent('reconnect'));
                })
            }
            Button(this.isZh() ? '关闭窗口' : 'Close')
              .height(36)
              .backgroundColor('#2A2E38')
              .fontColor('#F47C71')
              .fontSize(13)
              .onClick((): void => {
                this.disconnectAndClose();
              })
          }
        }
        .padding(24)
        .backgroundColor('#E61F222A')
        .borderRadius(14)
        .border({ width: 1, color: '#2C303A' })
        .constraintSize({ maxWidth: 420 })
        .margin({ top: 96 })
      }

      Column({ space: 8 }) {
        Row({ space: 8 }) {
          Button(this.toolbarCollapsed ? '▸' : '▾')
            .height(32)
            .backgroundColor('#23262F')
            .fontColor('#E7E9EF')
            .fontSize(13)
            .onClick((): void => {
              this.toolbarCollapsed = !this.toolbarCollapsed;
            })

          Text(this.toolbarCollapsed ? this.ui.title : `${this.ui.title} · ${this.statusLabel()}`)
            .fontSize(13)
            .fontColor('#E7E9EF')
            .maxLines(1)
            .constraintSize({ maxWidth: 260 })

          if (!this.toolbarCollapsed) {
            if (this.ui.displays.length > 1) {
              Button(this.isZh() ? '切换屏幕' : 'Display')
                .height(32)
                .backgroundColor('#23262F')
                .fontColor('#E7E9EF')
                .fontSize(12)
                .onClick((): void => {
                  this.cycleDisplay();
                })
            }

            Button(`${this.isZh() ? '编码' : 'Codec'}: ${this.ui.codecPreference.toUpperCase()}`)
              .height(32)
              .backgroundColor('#23262F')
              .fontColor('#E7E9EF')
              .fontSize(12)
              .onClick((): void => {
                this.cycleCodec();
              })

            Button(this.ui.control ? (this.isZh() ? '操控中' : 'Control') : (this.isZh() ? '仅观看' : 'View Only'))
              .height(32)
              .backgroundColor(this.ui.control ? '#2B3566' : '#23262F')
              .fontColor(this.ui.control ? '#8E9BFF' : '#A3A9B7')
              .fontSize(12)
              .onClick((): void => {
                emitViewerJsonEvent(serializeSetControlEvent(!this.ui.control));
              })

            Button(this.trackpadMode ? (this.isZh() ? '触控板' : 'Trackpad') : (this.isZh() ? '直触' : 'Touch'))
              .height(32)
              .backgroundColor('#23262F')
              .fontColor('#E7E9EF')
              .fontSize(12)
              .onClick((): void => {
                this.trackpadMode = !this.trackpadMode;
              })

            if (this.ui.audioAvailable) {
              Button(this.ui.audioMuted ? (this.isZh() ? '已静音' : 'Muted') : (this.isZh() ? '声音' : 'Audio'))
                .height(32)
                .backgroundColor('#23262F')
                .fontColor(this.ui.audioMuted ? '#A3A9B7' : '#4CC38A')
                .fontSize(12)
                .onClick((): void => {
                  emitViewerJsonEvent(serializeSetAudioMutedEvent(!this.ui.audioMuted));
                })
            }

            Button(this.isZh() ? '输入/粘贴' : 'Type/Paste')
              .height(32)
              .backgroundColor(this.textBarOpen ? '#2B3566' : '#23262F')
              .fontColor('#E7E9EF')
              .fontSize(12)
              .onClick((): void => {
                this.textBarOpen = !this.textBarOpen;
              })

            Button('100%')
              .height(32)
              .backgroundColor('#23262F')
              .fontColor('#A3A9B7')
              .fontSize(12)
              .onClick((): void => {
                viewer.viewerSendTouch(17, 0, 0, 0, 0);
              })
          }

          Button(this.isZh() ? '断开' : 'Disconnect')
            .height(32)
            .backgroundColor('#3A2024')
            .fontColor('#F47C71')
            .fontSize(12)
            .onClick((): void => {
              this.disconnectAndClose();
            })
        }
        .padding({ left: 10, right: 10, top: 6, bottom: 6 })
        .backgroundColor('#E61F222A')
        .borderRadius(12)
        .border({ width: 1, color: '#2C303A' })

        if (this.textBarOpen) {
          Row({ space: 8 }) {
            TextInput({
              text: this.textDraft,
              placeholder: this.isZh() ? '输入或粘贴要发送到远程桌面的文本...' : 'Type or paste text to send to remote desktop...',
            })
              .width(300)
              .height(36)
              .fontColor('#E7E9EF')
              .placeholderColor('#7C8393')
              .backgroundColor('#23262F')
              .onChange((val: string): void => {
                this.textDraft = val;
              })
              .onSubmit((): void => {
                this.commitDraftText();
              })

            Button(this.isZh() ? '发送' : 'Send')
              .height(36)
              .backgroundColor('#4A5BD4')
              .fontColor('#FFFFFF')
              .fontSize(12)
              .onClick((): void => {
                this.commitDraftText();
              })
          }
          .padding(8)
          .backgroundColor('#E61F222A')
          .borderRadius(12)
          .border({ width: 1, color: '#2C303A' })
        }
      }
      .margin({ top: 12 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#050A20')
  }
}
