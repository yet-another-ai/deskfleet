import { RemoteDesktopOverlay } from '@deskfleet/capacitor-bridge';
import { CapBridge, CapWebView } from '@yet-another-ai/cap-ohos';

@Entry({ useSharedStorage: true })
@Component
struct Index {
  @LocalStorageProp('capacitorBridgeId') bridgeId: string = '';

  onBackPress(): boolean {
    const bridge = CapBridge.getById(this.bridgeId);
    return bridge ? bridge.onBackPress() : false;
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      CapWebView({ bridgeId: this.bridgeId })
        .width('100%')
        .height('100%')
      RemoteDesktopOverlay({ bridgeId: this.bridgeId })
    }
    .width('100%')
    .height('100%')
  }
}
