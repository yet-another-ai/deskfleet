import { RemoteDesktopView } from '@deskfleet/capacitor-bridge';

@Entry
@Component
struct RemoteDesktop {
  build() {
    Column() {
      RemoteDesktopView()
    }
    .width('100%')
    .height('100%')
  }
}
