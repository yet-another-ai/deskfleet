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
    Column() {
      CapWebView({ bridgeId: this.bridgeId })
    }
    .width('100%')
    .height('100%')
  }
}
