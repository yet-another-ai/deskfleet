import { display } from '@kit.ArkUI';
import { RemoteDesktopView } from './RemoteDesktopView';
import {
  hideBridgeSessionToBackground,
  subscribeBridgeViewerPresentation,
  toggleBridgeSessionDrawer,
  ViewerPresentationSnapshot,
} from './ViewerProtocol';

/**
 * In-page native viewer host mounted inside the main Capacitor page's `Stack`.
 * Fullscreen occupies 100%, drawer uses HarmonyOS's official `bindSheet` with
 * `enableOutsideInteractive: true` so the top Capacitor WebView stays unobstructed,
 * and hiding unmounts `XComponent` to pause GPU rendering while keeping WebRTC alive.
 */
@Component
export struct RemoteDesktopOverlay {
  @Prop bridgeId: string = '';
  @State private fullscreenSessions: Array<string> = [];
  @State private drawerSessions: Array<string> = [];
  @State private sheetOpen: boolean = false;
  private unsubscribePresentation: (() => void) | null = null;

  aboutToAppear(): void {
    this.unsubscribePresentation = subscribeBridgeViewerPresentation(
      this.bridgeId,
      (next: ViewerPresentationSnapshot): void => {
        if (next.sessionId === null) {
          this.fullscreenSessions = [];
          this.drawerSessions = [];
          this.sheetOpen = false;
        } else if (next.inDrawer) {
          this.fullscreenSessions = [];
          this.drawerSessions = [next.sessionId];
          this.sheetOpen = true;
        } else {
          this.sheetOpen = false;
          this.drawerSessions = [];
          this.fullscreenSessions = [next.sessionId];
        }
      },
    );
  }

  aboutToDisappear(): void {
    if (this.unsubscribePresentation) {
      this.unsubscribePresentation();
      this.unsubscribePresentation = null;
    }
  }

  @Builder
  private drawerSheetBuilder() {
    Column() {
      // Extends the system drag bar's hit target below the pill while keeping XComponent canvas gestures isolated.
      Row()
        .width('100%')
        .height(12)

      ForEach(
        this.drawerSessions,
        (sid: string): void => {
          RemoteDesktopView({
            sessionId: sid,
            bridgeId: this.bridgeId,
            inDrawer: true,
          })
            .layoutWeight(1)
            .width('100%')
        },
        (sid: string): string => sid,
      )
    }
    .width('100%')
    .height('100%')
  }

  build() {
    Stack() {
      ForEach(
        this.fullscreenSessions,
        (sid: string): void => {
          RemoteDesktopView({
            sessionId: sid,
            bridgeId: this.bridgeId,
            inDrawer: false,
          })
            .width('100%')
            .height('100%')
        },
        (sid: string): string => sid,
      )
    }
    .width(this.fullscreenSessions.length > 0 ? '100%' : 0)
    .height(this.fullscreenSessions.length > 0 ? '100%' : 0)
    .hitTestBehavior(this.fullscreenSessions.length > 0 ? HitTestMode.Default : HitTestMode.None)
    .bindSheet($$this.sheetOpen, this.drawerSheetBuilder(), {
      detents: ['50%', SheetSize.LARGE],
      dragBar: true,
      showClose: false,
      enableOutsideInteractive: true,
      preferType: SheetType.BOTTOM,
      mode: SheetMode.EMBEDDED,
      backgroundColor: '#141416',
      onDetentsDidChange: (heightPx: number): void => {
        const sid = this.drawerSessions.length > 0 ? this.drawerSessions[0] : null;
        if (sid === null) {
          return;
        }
        try {
          const screenH = display.getDefaultDisplaySync().height;
          if (screenH > 0 && heightPx >= screenH * 0.72) {
            toggleBridgeSessionDrawer(this.bridgeId, sid, false);
          }
        } catch {}
      },
      onWillDismiss: (action: DismissSheetAction): void => {
        if (action.reason === DismissReason.SLIDE_DOWN || action.reason === DismissReason.CLOSE_BUTTON) {
          action.dismiss();
          const sid = this.drawerSessions.length > 0 ? this.drawerSessions[0] : null;
          if (sid !== null) {
            hideBridgeSessionToBackground(this.bridgeId, sid);
          }
        }
      },
    })
  }
}
