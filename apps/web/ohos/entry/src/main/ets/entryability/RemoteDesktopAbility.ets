import { UIAbility } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { deviceInfo } from '@kit.BasicServicesKit';
import {
  attachRemoteDesktopAbilityContext,
  detachRemoteDesktopAbilityContext,
} from '@deskfleet/capacitor-bridge';

export default class RemoteDesktopAbility extends UIAbility {
  override onWindowStageCreate(windowStage: window.WindowStage): void {
    attachRemoteDesktopAbilityContext(this.context);
    windowStage.loadContent('pages/RemoteDesktop', (err): void => {
      if (err && err.code) {
        return;
      }
      windowStage.getMainWindow()
        .then((win: window.Window): void => {
          try {
            if (deviceInfo.deviceType !== '2in1') {
              win.setWindowLayoutFullScreen(true).catch((): void => {});
            }
          } catch {
            // Ignore on unsupported window environments.
          }
        })
        .catch((): void => {});
    });
  }

  override onDestroy(): void {
    detachRemoteDesktopAbilityContext();
  }
}
