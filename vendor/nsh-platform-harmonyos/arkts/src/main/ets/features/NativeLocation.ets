import { abilityAccessCtrl, bundleManager, common, Permissions } from "@kit.AbilityKit";
import preferences from "@ohos.data.preferences";
import geoLocationManager from "@ohos.geoLocationManager";
import { LocationDriver } from "../core/NshRuntimeTypes";

const PERM_APPROXIMATE: Permissions = "ohos.permission.APPROXIMATELY_LOCATION";
const PERM_PRECISE: Permissions = "ohos.permission.LOCATION";
const LOCATION_SYSCAP = "SystemCapability.Location.Location.Core";
const PREFS_NAME = "nsh-location";
const PREFS_ASKED_KEY = "asked";

interface LocationPermissionResult {
  asked: boolean;
  prompted: boolean;
  status?: string;
}

const statusSubscribers: Set<NativeLocation> = new Set();
let sharedPermChangeCallback:
  | ((info: abilityAccessCtrl.PermissionStateChangeInfo) => void)
  | undefined = undefined;

function attachSharedPermissionListener(instance: NativeLocation): void {
  statusSubscribers.add(instance);
  if (sharedPermChangeCallback !== undefined) {
    return;
  }
  try {
    const atManager = abilityAccessCtrl.createAtManager();
    if (typeof atManager.on !== "function") {
      return;
    }
    const callback = (info: abilityAccessCtrl.PermissionStateChangeInfo): void => {
      if (info?.permissionName !== PERM_APPROXIMATE) {
        return;
      }
      statusSubscribers.forEach((subscriber: NativeLocation): void => {
        subscriber.notifyStatusChanged();
      });
    };
    atManager.on("selfPermissionStateChange", [PERM_APPROXIMATE], callback);
    sharedPermChangeCallback = callback;
  } catch {}
}

function detachSharedPermissionListener(instance: NativeLocation): void {
  statusSubscribers.delete(instance);
  if (statusSubscribers.size > 0 || sharedPermChangeCallback === undefined) {
    return;
  }
  const callback = sharedPermChangeCallback;
  sharedPermChangeCallback = undefined;
  try {
    const atManager = abilityAccessCtrl.createAtManager();
    if (typeof atManager.off === "function") {
      atManager.off("selfPermissionStateChange", [PERM_APPROXIMATE], callback);
    }
  } catch {}
}

function isLocationCapabilitySupported(): boolean {
  try {
    return canIUse(LOCATION_SYSCAP);
  } catch {
    return false;
  }
}

function readDeclaredLocationPermissions(): Permissions[] {
  const declared: Permissions[] = [];
  try {
    const info = bundleManager.getBundleInfoForSelfSync(
      bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_REQUESTED_PERMISSION,
    );
    const details = info.reqPermissionDetails ?? [];
    let hasApprox = false;
    let hasPrecise = false;
    for (let i = 0; i < details.length; i++) {
      const name = details[i]?.name;
      if (name === PERM_APPROXIMATE) {
        hasApprox = true;
      } else if (name === PERM_PRECISE) {
        hasPrecise = true;
      }
    }
    // `OH_Location_StartLocating` and `OH_Location_StopLocating` require
    // `APPROXIMATELY_LOCATION`; declaring precise `LOCATION` alone is invalid
    // on HarmonyOS / OpenHarmony.
    if (hasApprox) {
      declared.push(PERM_APPROXIMATE);
      if (hasPrecise) {
        declared.push(PERM_PRECISE);
      }
    }
  } catch {}
  return declared;
}

export class NativeLocation implements LocationDriver {
  private readonly context: common.UIAbilityContext;
  private readonly settings?: preferences.Preferences;
  private readonly declaredPermissions: Permissions[];
  private readonly available: boolean;
  private asked: boolean = false;
  private inFlight?: Promise<LocationPermissionResult>;
  private enabledChangeHandler?: (enabled: boolean) => void;
  private statusChangeHandler?: (status?: string) => void;
  private closed: boolean = false;

  constructor(context: common.UIAbilityContext) {
    this.context = context;
    this.declaredPermissions = readDeclaredLocationPermissions();
    this.available = isLocationCapabilitySupported() && this.declaredPermissions.length > 0;
    try {
      this.settings = preferences.getPreferencesSync(context, { name: PREFS_NAME });
      this.asked = this.settings.getSync(PREFS_ASKED_KEY, false) === true;
    } catch {}
  }

  isAvailable(): boolean {
    return this.available;
  }

  wasAsked(): boolean {
    return this.asked;
  }

  queryStatus(): string | undefined {
    if (!this.available) {
      return undefined;
    }
    try {
      const atManager = abilityAccessCtrl.createAtManager();
      if (typeof atManager.getSelfPermissionStatus !== "function") {
        return undefined;
      }
      const approx = atManager.getSelfPermissionStatus(PERM_APPROXIMATE);
      if (approx === abilityAccessCtrl.PermissionStatus.GRANTED) {
        return "granted";
      }
      if (approx === abilityAccessCtrl.PermissionStatus.NOT_DETERMINED) {
        // User has not been asked yet or switched the permission to "Ask each time".
        if (this.asked) {
          this.asked = false;
          try {
            this.settings?.putSync(PREFS_ASKED_KEY, false);
            void this.settings?.flush();
          } catch {}
        }
        return "notDetermined";
      }
      if (approx === abilityAccessCtrl.PermissionStatus.RESTRICTED) {
        return "restricted";
      }
      if (approx === abilityAccessCtrl.PermissionStatus.DENIED) {
        return "denied";
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  observeEnabledChange(onChange: (enabled: boolean) => void): void {
    if (!this.available || this.closed) {
      return;
    }
    this.clearEnabledChangeListener();
    const handler = (enabled: boolean): void => {
      if (!this.closed) {
        onChange(enabled);
      }
    };
    try {
      geoLocationManager.on("locationEnabledChange", handler);
      this.enabledChangeHandler = handler;
    } catch {}
  }

  observeStatusChange(onChange: (status?: string) => void): void {
    if (!this.available || this.closed) {
      return;
    }
    this.statusChangeHandler = onChange;
    attachSharedPermissionListener(this);
  }

  notifyStatusChanged(): void {
    if (this.closed || this.statusChangeHandler === undefined) {
      return;
    }
    this.statusChangeHandler(this.queryStatus());
  }

  private clearEnabledChangeListener(): void {
    if (this.enabledChangeHandler !== undefined) {
      try {
        geoLocationManager.off("locationEnabledChange", this.enabledChangeHandler);
      } catch {}
      this.enabledChangeHandler = undefined;
    }
  }

  async requestPermission(
    _key: number,
    reply: (asked: boolean, prompted: boolean, status?: string) => void,
  ): Promise<void> {
    if (this.closed) {
      return;
    }
    if (!this.available || this.declaredPermissions.length === 0) {
      reply(this.asked, false, this.queryStatus());
      return;
    }
    let pending = this.inFlight;
    if (pending === undefined) {
      pending = this.performRequest();
      this.inFlight = pending;
      pending.finally((): void => {
        if (this.inFlight === pending) {
          this.inFlight = undefined;
        }
      });
    }
    const outcome = await pending;
    if (!this.closed) {
      reply(outcome.asked, outcome.prompted, outcome.status);
    }
  }

  private async performRequest(): Promise<LocationPermissionResult> {
    try {
      const result = await abilityAccessCtrl
        .createAtManager()
        .requestPermissionsFromUser(this.context, this.declaredPermissions);
      const results = result.authResults ?? [];
      // Only treat explicit grant (0) or denial (-1) as processed; invalid (2) must not set asked.
      const anyProcessed =
        results.length > 0 &&
        results.some((value: number): boolean => value === 0 || value === -1);
      const status = this.queryStatus();
      if (anyProcessed && status !== "notDetermined") {
        this.asked = true;
        try {
          this.settings?.putSync(PREFS_ASKED_KEY, true);
          await this.settings?.flush();
        } catch {}
      }
      return { asked: this.asked, prompted: anyProcessed, status };
    } catch (error) {
      console.warn(`NSH location permission request: ${String(error)}`);
      const status = this.queryStatus();
      return { asked: this.asked, prompted: false, status };
    }
  }

  close(): void {
    this.closed = true;
    this.statusChangeHandler = undefined;
    detachSharedPermissionListener(this);
    this.clearEnabledChangeListener();
  }
}
