import { AbilityLifecycleCallback, common, UIAbility } from "@kit.AbilityKit";
import { window } from "@kit.ArkUI";
import { PushDriver, PushEventPayload, PushEventReply } from "../core/NshRuntimeTypes";
import {
  getPlatformProviders,
  NshPushForegroundPresentation,
  NshPushListener,
  NshPushMessage,
  NshPushProvider,
} from "../providers/PlatformProviders";

interface PushNativeModule {
  nshPushEvent(event: PushEventPayload): PushEventReply;
}

interface PushErrorCarrier {
  code?: number;
  message?: string;
}

interface AttachedAbility {
  provider: NshPushProvider;
  cleanup: () => void;
}

const DEFAULT_PRESENTATION: NshPushForegroundPresentation = {
  banner: true,
  list: true,
  sound: true,
  badge: true,
};

let cachedPushNative: PushNativeModule | undefined = undefined;
const attachedAbilities: Map<UIAbility, AttachedAbility> = new Map();
const pendingBackgroundCompletions: Map<number, (result: string) => void> = new Map();
let listenerBoundProvider: NshPushProvider | undefined = undefined;
let livePushInstances: number = 0;
let pushLifecycleRegistered: boolean = false;
let warnedMissingPushAbility: boolean = false;
let tokenEpoch: number = 0;
let requiredTokenEpoch: number = 0;
let inFlightRegistration: Promise<void> | undefined = undefined;

function formatPushError(error: Object | undefined | null): string {
  if (error === undefined || error === null) {
    return String(error);
  }
  if (typeof error === "object") {
    const carrier = error as PushErrorCarrier;
    const code =
      typeof carrier.code === "number" && Number.isFinite(carrier.code) ? carrier.code : undefined;
    const message =
      typeof carrier.message === "string" && carrier.message.trim().length > 0
        ? carrier.message.trim()
        : undefined;
    if (code !== undefined && message !== undefined) {
      return `${code}: ${message}`;
    }
    if (code !== undefined) {
      return `code ${code}`;
    }
    if (message !== undefined) {
      return message;
    }
  }
  const fallback = String(error).trim();
  return fallback.length > 0 ? fallback : "push registration failed";
}

function getPushNative(): PushNativeModule | undefined {
  if (cachedPushNative !== undefined) {
    return cachedPushNative;
  }
  const libraryName = "libnsh_platform_harmonyos.so";
  try {
    const loaded: ESObject = loadNativeModule(libraryName);
    const candidate: ESObject =
      typeof loaded?.nshPushEvent === "function" ? loaded : loaded?.default;
    const mod = candidate as PushNativeModule;
    if (mod && typeof mod.nshPushEvent === "function") {
      cachedPushNative = mod;
      return mod;
    }
  } catch (error) {
    console.warn(`NSH push native module failed to load: ${String(error)}`);
  }
  return undefined;
}

function emitPushEvent(event: PushEventPayload): PushEventReply | undefined {
  const mod = getPushNative();
  if (mod === undefined) {
    return undefined;
  }
  try {
    return mod.nshPushEvent(event);
  } catch (error) {
    console.warn(`NSH push event delivery failed: ${String(error)}`);
    return undefined;
  }
}

const sharedPushListener: NshPushListener = {
  onToken: (token: string): void => {
    if (typeof token === "string" && token.trim().length > 0) {
      tokenEpoch += 1;
      emitPushEvent({ kind: "token", token });
    }
  },
  onNotification: (message: NshPushMessage): NshPushForegroundPresentation => {
    const reply = emitPushEvent({
      kind: "notification",
      id: message?.id,
      threadId: message?.threadId,
      payload: typeof message?.payload === "string" ? message.payload : "",
    });
    if (reply === undefined) {
      return {
        banner: DEFAULT_PRESENTATION.banner,
        list: DEFAULT_PRESENTATION.list,
        sound: DEFAULT_PRESENTATION.sound,
        badge: DEFAULT_PRESENTATION.badge,
      };
    }
    return {
      banner: reply.banner,
      list: reply.list,
      sound: reply.sound,
      badge: reply.badge,
    };
  },
  onBackground: (message: NshPushMessage, complete: (result: string) => void): void => {
    let finished = false;
    const finish = (result: string): void => {
      if (finished) {
        return;
      }
      finished = true;
      try {
        complete(result);
      } catch {}
    };
    const reply = emitPushEvent({
      kind: "background",
      id: message?.id,
      threadId: message?.threadId,
      payload: typeof message?.payload === "string" ? message.payload : "",
    });
    if (reply !== undefined && typeof reply.completionId === "number" && reply.completionId > 0) {
      pendingBackgroundCompletions.set(reply.completionId, finish);
    } else {
      finish("noData");
    }
  },
};

function ensureProviderListener(provider: NshPushProvider): void {
  if (listenerBoundProvider === provider) {
    return;
  }
  if (listenerBoundProvider !== undefined) {
    try {
      listenerBoundProvider.setListener?.(undefined);
    } catch {}
    listenerBoundProvider = undefined;
  }
  try {
    provider.setListener?.(sharedPushListener);
    listenerBoundProvider = provider;
  } catch (error) {
    console.warn(`NSH push setListener failed: ${formatPushError(error as Object)}`);
  }
}

function maybeDetachProviderListener(): void {
  if (livePushInstances === 0 && attachedAbilities.size === 0 && listenerBoundProvider !== undefined) {
    const prev = listenerBoundProvider;
    listenerBoundProvider = undefined;
    try {
      prev.setListener?.(undefined);
    } catch {}
  }
}

class PushAbilityLifecycleListener extends AbilityLifecycleCallback {
  onAbilityCreate(_ability: UIAbility): void {}
  onWindowStageCreate(_ability: UIAbility, _windowStage: window.WindowStage): void {}
  onWindowStageActive(_ability: UIAbility, _windowStage: window.WindowStage): void {}
  onWindowStageInactive(_ability: UIAbility, _windowStage: window.WindowStage): void {}
  onWindowStageDestroy(_ability: UIAbility, _windowStage: window.WindowStage): void {}
  onAbilityDestroy(ability: UIAbility): void {
    detachPushAbility(ability);
  }
  onAbilityForeground(_ability: UIAbility): void {}
  onAbilityBackground(_ability: UIAbility): void {}
  onAbilityContinue(_ability: UIAbility): void {}
}

function ensurePushAbilityLifecycle(ability: UIAbility): void {
  if (pushLifecycleRegistered) {
    return;
  }
  try {
    const appContext = ability.context?.getApplicationContext?.();
    if (appContext && typeof appContext.on === "function") {
      appContext.on("abilityLifecycle", new PushAbilityLifecycleListener());
      pushLifecycleRegistered = true;
    }
  } catch {}
}

function detachPushAbility(ability: UIAbility): void {
  const existing = attachedAbilities.get(ability);
  if (existing !== undefined) {
    attachedAbilities.delete(ability);
    try {
      existing.cleanup();
    } catch {}
  }
  maybeDetachProviderListener();
}

/** Forward the Ability's onCreate so Push Kit can register token and message listeners. */
export function onPushAbilityCreate(ability: UIAbility): void {
  ensurePushAbilityLifecycle(ability);
  const provider = getPlatformProviders().push;
  ensureProviderListener(provider);
  const existing = attachedAbilities.get(ability);
  if (existing !== undefined) {
    if (existing.provider === provider) {
      return;
    }
    try {
      existing.cleanup();
    } catch {}
    attachedAbilities.delete(ability);
  }
  if (typeof provider.attachAbility !== "function") {
    return;
  }
  try {
    const cleanup = provider.attachAbility(ability);
    attachedAbilities.set(ability, { provider, cleanup });
  } catch (error) {
    console.warn(`NSH push attachAbility failed: ${formatPushError(error as Object)}`);
  }
}

export function completePushBackground(completionId: number, result: string): void {
  const finish = pendingBackgroundCompletions.get(completionId);
  if (finish !== undefined) {
    pendingBackgroundCompletions.delete(completionId);
    finish(result);
  }
}

export class NativePush implements PushDriver {
  private readonly context: common.UIAbilityContext;
  private closed: boolean = false;

  constructor(context: common.UIAbilityContext) {
    this.context = context;
    livePushInstances += 1;
    const provider = getPlatformProviders().push;
    ensureProviderListener(provider);
    if (
      !warnedMissingPushAbility &&
      typeof provider.attachAbility === "function" &&
      attachedAbilities.size === 0
    ) {
      let available = false;
      try {
        available = provider.isAvailable() === true;
      } catch {
        available = false;
      }
      if (available) {
        warnedMissingPushAbility = true;
        console.warn(
          "NSH push is available but no UIAbility is attached; call onPushAbilityCreate(this) " +
            "in UIAbility.onCreate() and declare action.ohos.push.listener in module.json5 to " +
            "receive tokens and push messages",
        );
      }
    }
  }

  register(): Promise<void> {
    requiredTokenEpoch = tokenEpoch;
    if (inFlightRegistration !== undefined) {
      return inFlightRegistration;
    }
    let finished = false;
    let work: Promise<void> | undefined = undefined;
    const run = async (): Promise<void> => {
      try {
        const provider = getPlatformProviders().push;
        ensureProviderListener(provider);
        if (!provider.isAvailable()) {
          if (tokenEpoch === requiredTokenEpoch) {
            emitPushEvent({
              kind: "registration-error",
              error: "push service is unavailable",
            });
          }
          return;
        }
        const token = await provider.getToken(this.context);
        if (typeof token === "string" && token.trim().length > 0) {
          tokenEpoch += 1;
          emitPushEvent({
            kind: "token",
            token,
          });
        } else if (tokenEpoch === requiredTokenEpoch) {
          emitPushEvent({
            kind: "registration-error",
            error: "push provider returned an empty token",
          });
        }
      } catch (error) {
        if (tokenEpoch === requiredTokenEpoch) {
          emitPushEvent({
            kind: "registration-error",
            error: formatPushError(error as Object),
          });
        }
      } finally {
        finished = true;
        if (work !== undefined && inFlightRegistration === work) {
          inFlightRegistration = undefined;
        }
      }
    };
    work = run();
    if (!finished) {
      inFlightRegistration = work;
    }
    return work;
  }

  completeBackground(completionId: number, result: string): void {
    completePushBackground(completionId, result);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    livePushInstances = Math.max(0, livePushInstances - 1);
    maybeDetachProviderListener();
  }
}
