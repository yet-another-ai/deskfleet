import { common } from "@kit.AbilityKit";
import { deviceInfo, emitter } from "@kit.BasicServicesKit";
import type statusBarManager from "@hms.pcService.statusBarManager";
import {
  NshTrayGroupMenu,
  NshTrayIcon,
  NshTrayItem,
  NshTrayProvider,
} from "./PlatformProviderTypes";

function toHmsStatusBarMenus(
  menus: NshTrayGroupMenu[],
): statusBarManager.StatusBarGroupMenu[] {
  const groups: statusBarManager.StatusBarGroupMenu[] = [];
  for (let g = 0; g < menus.length; g++) {
    const srcGroup = menus[g];
    const dstGroup: statusBarManager.StatusBarMenuItem[] = [];
    for (let i = 0; i < srcGroup.length; i++) {
      const item = srcGroup[i];
      let subMenu: statusBarManager.StatusBarSubMenuItem[] | undefined = undefined;
      if (item.subMenu !== undefined) {
        subMenu = [];
        for (let s = 0; s < item.subMenu.length; s++) {
          const sub = item.subMenu[s];
          const hmsSub: statusBarManager.StatusBarSubMenuItem = {
            subTitle: sub.subTitle,
            menuAction: {
              abilityName: sub.menuAction.abilityName,
              moduleName: sub.menuAction.moduleName,
              notifyOnly: sub.menuAction.notifyOnly,
              menuCode: sub.menuAction.menuCode,
            },
            menuCode: sub.menuCode,
            options:
              sub.options !== undefined ? { selected: sub.options.selected } : undefined,
          };
          subMenu.push(hmsSub);
        }
      }
      const hmsItem: statusBarManager.StatusBarMenuItem = {
        title: item.title,
        menuAction:
          item.menuAction !== undefined
            ? {
                abilityName: item.menuAction.abilityName,
                moduleName: item.menuAction.moduleName,
                notifyOnly: item.menuAction.notifyOnly,
                menuCode: item.menuAction.menuCode,
              }
            : undefined,
        subMenu,
        menuCode: item.menuCode,
        options:
          item.options !== undefined ? { selected: item.options.selected } : undefined,
      };
      dstGroup.push(hmsItem);
    }
    groups.push(dstGroup);
  }
  return groups;
}

export class HmsTrayProvider implements NshTrayProvider {
  private removeSyncFn?: (context: common.UIAbilityContext) => void;
  private onIconClickFn?: (callback: (event: emitter.EventData) => void) => void;
  private offIconClickFn?: (callback: (event: emitter.EventData) => void) => void;
  private onRightMenuClickFn?: (callback: (event: emitter.EventData) => void) => void;
  private offRightMenuClickFn?: (callback: (event: emitter.EventData) => void) => void;
  private readonly pendingIconCallbacks: Set<(event: emitter.EventData) => void> = new Set();
  private readonly pendingMenuCallbacks: Set<(event: emitter.EventData) => void> = new Set();

  private async bindKit(): Promise<void> {
    if (this.removeSyncFn !== undefined) {
      return;
    }
    const kit = await import("@hms.pcService.statusBarManager");
    this.removeSyncFn = (context: common.UIAbilityContext): void => {
      kit.default.removeFromStatusBar(context);
    };
    this.onIconClickFn = (callback: (event: emitter.EventData) => void): void => {
      kit.default.on("statusBarIconClick", callback);
    };
    this.offIconClickFn = (callback: (event: emitter.EventData) => void): void => {
      kit.default.off("statusBarIconClick", callback);
    };
    this.onRightMenuClickFn = (callback: (event: emitter.EventData) => void): void => {
      kit.default.on("rightMenuClick", callback);
    };
    this.offRightMenuClickFn = (callback: (event: emitter.EventData) => void): void => {
      kit.default.off("rightMenuClick", callback);
    };
    this.pendingIconCallbacks.forEach((cb: (event: emitter.EventData) => void) => {
      this.onIconClickFn?.(cb);
    });
    this.pendingIconCallbacks.clear();
    this.pendingMenuCallbacks.forEach((cb: (event: emitter.EventData) => void) => {
      this.onRightMenuClickFn?.(cb);
    });
    this.pendingMenuCallbacks.clear();
  }

  async isAvailable(context: common.UIAbilityContext): Promise<boolean> {
    if (!canIUse("SystemCapability.PCService.StatusBarManager")) {
      return false;
    }
    await this.bindKit();
    const kit = await import("@hms.pcService.statusBarManager");
    if (deviceInfo.sdkApiVersion >= 26) {
      try {
        const supported = await kit.default.isStatusBarCapabilitySupported(context);
        if (!supported) {
          return false;
        }
      } catch {}
    }
    return true;
  }

  async addToStatusBar(context: common.UIAbilityContext, item: NshTrayItem): Promise<void> {
    await this.bindKit();
    const kit = await import("@hms.pcService.statusBarManager");
    const hmsItem: statusBarManager.StatusBarItem = {
      icons: {
        white: item.icons.white,
        black: item.icons.black,
      },
      quickOperation: {
        title: item.quickOperation.title,
        height: item.quickOperation.height,
        abilityName: item.quickOperation.abilityName,
        moduleName: item.quickOperation.moduleName,
      },
      statusBarGroupMenu:
        item.statusBarGroupMenu !== undefined
          ? toHmsStatusBarMenus(item.statusBarGroupMenu)
          : undefined,
      hoverTips: item.hoverTips,
    };
    await new Promise<void>((resolve, reject) => {
      try {
        if (deviceInfo.sdkApiVersion >= 14) {
          kit.default.addToStatusBar(context, hmsItem, (err): void => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        } else {
          kit.default.addToStatusBar(context, hmsItem);
          resolve();
        }
      } catch (error) {
        reject(error);
      }
    });
  }

  async removeFromStatusBar(context: common.UIAbilityContext): Promise<void> {
    await this.bindKit();
    const kit = await import("@hms.pcService.statusBarManager");
    await new Promise<void>((resolve, reject) => {
      try {
        if (deviceInfo.sdkApiVersion >= 14) {
          kit.default.removeFromStatusBar(context, (err): void => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        } else {
          kit.default.removeFromStatusBar(context);
          resolve();
        }
      } catch (error) {
        reject(error);
      }
    });
  }

  removeFromStatusBarSync(context: common.UIAbilityContext): void {
    try {
      this.removeSyncFn?.(context);
    } catch {}
  }

  async updateStatusBarMenu(
    context: common.UIAbilityContext,
    menus: NshTrayGroupMenu[],
  ): Promise<void> {
    await this.bindKit();
    const kit = await import("@hms.pcService.statusBarManager");
    const hmsMenus = toHmsStatusBarMenus(menus);
    await new Promise<void>((resolve, reject) => {
      try {
        if (deviceInfo.sdkApiVersion >= 14) {
          kit.default.updateStatusBarMenu(context, hmsMenus, (err): void => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        } else {
          kit.default.updateStatusBarMenu(context, hmsMenus);
          resolve();
        }
      } catch (error) {
        reject(error);
      }
    });
  }

  async updateStatusBarIcon(context: common.UIAbilityContext, icon: NshTrayIcon): Promise<void> {
    await this.bindKit();
    const kit = await import("@hms.pcService.statusBarManager");
    const hmsIcon: statusBarManager.StatusBarIcon = {
      white: icon.white,
      black: icon.black,
    };
    await new Promise<void>((resolve, reject) => {
      try {
        if (deviceInfo.sdkApiVersion >= 14) {
          kit.default.updateStatusBarIcon(context, hmsIcon, (err): void => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        } else {
          kit.default.updateStatusBarIcon(context, hmsIcon);
          resolve();
        }
      } catch (error) {
        reject(error);
      }
    });
  }

  async updateStatusBarHoverTips(context: common.UIAbilityContext, tips: string): Promise<void> {
    await this.bindKit();
    const kit = await import("@hms.pcService.statusBarManager");
    await kit.default.updateStatusBarHoverTips(context, tips);
  }

  onIconClick(callback: (event: emitter.EventData) => void): void {
    if (this.onIconClickFn !== undefined) {
      this.onIconClickFn(callback);
    } else {
      this.pendingIconCallbacks.add(callback);
    }
  }

  offIconClick(callback: (event: emitter.EventData) => void): void {
    this.pendingIconCallbacks.delete(callback);
    this.offIconClickFn?.(callback);
  }

  onRightMenuClick(callback: (event: emitter.EventData) => void): void {
    if (this.onRightMenuClickFn !== undefined) {
      this.onRightMenuClickFn(callback);
    } else {
      this.pendingMenuCallbacks.add(callback);
    }
  }

  offRightMenuClick(callback: (event: emitter.EventData) => void): void {
    this.pendingMenuCallbacks.delete(callback);
    this.offRightMenuClickFn?.(callback);
  }
}
