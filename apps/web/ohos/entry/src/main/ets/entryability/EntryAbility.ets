import { BridgeUIAbility, CapBridge } from '@yet-another-ai/cap-ohos';
import { registerGeneratedPlugins } from '../capacitor/GeneratedPlugins';

export default class EntryAbility extends BridgeUIAbility {
  protected override registerPlugins(bridge: CapBridge): void {
    registerGeneratedPlugins(bridge);
  }
}
