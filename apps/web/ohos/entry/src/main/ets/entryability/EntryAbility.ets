import { AbilityConstant, Want } from '@kit.AbilityKit';
import { BridgeUIAbility, CapBridge } from '@yet-another-ai/cap-ohos';
import {
  DeskFleetBridgePlugin,
  handleIncomingShareWant,
  isIncomingShareWant,
  isShareWantAction,
} from '@deskfleet/capacitor-bridge';
import { registerGeneratedPlugins } from '../capacitor/GeneratedPlugins';

export default class EntryAbility extends BridgeUIAbility {
  private handledLaunchShare: boolean = false;

  protected override registerPlugins(bridge: CapBridge): void {
    registerGeneratedPlugins(bridge);
  }

  override onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    const shareAction = isShareWantAction(want.action);
    const bridgeWant: Want = shareAction
      ? { bundleName: want.bundleName, abilityName: want.abilityName }
      : want;
    super.onCreate(bridgeWant, launchParam);
    if (shareAction && !this.handledLaunchShare && isIncomingShareWant(want, launchParam)) {
      this.handledLaunchShare = true;
      this.dispatchIncomingShare(want);
    }
  }

  override onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    if (isShareWantAction(want.action)) {
      if (isIncomingShareWant(want, launchParam)) {
        this.dispatchIncomingShare(want);
      }
      return;
    }
    super.onNewWant(want, launchParam);
  }

  private dispatchIncomingShare(want: Want): void {
    const plugin = this.bridge?.getPlugin(DeskFleetBridgePlugin.PLUGIN_NAME);
    if (plugin instanceof DeskFleetBridgePlugin) {
      handleIncomingShareWant(this.context, want, plugin);
    }
  }
}
