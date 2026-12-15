import { dispatchRemoteDesktopBackPress, RemoteDesktopView } from '@deskfleet/capacitor-bridge';

@Entry
@Component
struct RemoteDesktop {
  override onBackPress(): boolean {
    return dispatchRemoteDesktopBackPress();
  }

  build() {
    Column() {
      RemoteDesktopView()
    }
    .width('100%')
    .height('100%')
  }
}
