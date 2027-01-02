import { common, UIAbility } from "@kit.AbilityKit";
import { deviceInfo } from "@kit.BasicServicesKit";
import wantAgent from "@ohos.app.ability.wantAgent";
import notificationManager from "@ohos.notificationManager";
import type pushCommon from "@hms.core.push.pushCommon";
import pushService from "@hms.core.push.pushService";
import {
  NshPushForegroundPresentation,
  NshPushListener,
  NshPushMessage,
  NshPushProvider,
} from "./PlatformProviderTypes";

const DUPLICATE_RECEIVE_ERROR = 1000900005;
const LOCAL_NOTIFICATION_ID_BASE = 0x40000000;
const LOCAL_NOTIFICATION_ID_MAX = 0x7ffffffe;
// NotificationFlagStatus.TYPE_CLOSE = 2 (writable on API 23+; not re-exported on notificationManager).
const NOTIFICATION_FLAG_CLOSE = 2;

let nextLocalNotificationId = LOCAL_NOTIFICATION_ID_BASE;

interface PushErrorCarrier {
  code?: number;
  message?: string;
}

interface ParsedNotificationFields {
  notifyId?: number | string;
  threadId?: string;
  thread_id?: string;
  group?: string;
  title?: string;
  body?: string;
}

interface ParsedPushData {
  id?: number | string;
  msgId?: number | string;
  notifyId?: number | string;
  threadId?: string;
  thread_id?: string;
  title?: string;
  body?: string;
  notification?: ParsedNotificationFields;
}

interface HmsParsedPushMessage extends NshPushMessage {
  title?: string;
  body?: string;
}

interface AttachedHmsAbility {
  ability: UIAbility;
  tokenCallback?: (token: string) => void;
}

function isDuplicateReceiveError(error: Object | undefined | null): boolean {
  if (error === undefined || error === null || typeof error !== "object") {
    return false;
  }
  return (error as PushErrorCarrier).code === DUPLICATE_RECEIVE_ERROR;
}

function formatHmsPushError(error: Object | undefined | null): string {
  if (error === undefined || error === null) {
    return String(error);
  }
  if (typeof error === "object") {
    const carrier = error as PushErrorCarrier;
    const code =
      typeof carrier.code === "number" && Number.isFinite(carrier.code) ? carrier.code : undefined;
    const message =
      typeof carrier.message === "string" && carrier.message.length > 0
        ? carrier.message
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
  return String(error);
}

function readOptionalId(value: number | string | undefined): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return String(Math.trunc(value));
  }
  return undefined;
}

function readOptionalString(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveNotificationId(id?: string): number {
  if (typeof id === "string" && /^\d+$/.test(id)) {
    const parsed = Number.parseInt(id, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0x7fffffff) {
      return parsed;
    }
  }
  const allocated = nextLocalNotificationId;
  nextLocalNotificationId =
    allocated >= LOCAL_NOTIFICATION_ID_MAX ? LOCAL_NOTIFICATION_ID_BASE : allocated + 1;
  return allocated;
}

function resolveFallbackNotificationTitle(context?: common.UIAbilityContext): string {
  try {
    const labelId = context?.applicationInfo?.labelId;
    if (labelId !== undefined && context?.resourceManager !== undefined) {
      const label = context.resourceManager.getStringSync(labelId);
      if (typeof label === "string" && label.trim().length > 0) {
        return label.trim();
      }
    }
  } catch {}
  return " ";
}

async function presentForegroundNotification(
  context: common.UIAbilityContext | undefined,
  message: HmsParsedPushMessage,
  presentation: NshPushForegroundPresentation,
): Promise<void> {
  if (!presentation.banner && !presentation.list) {
    return;
  }
  const rawTitle = message.title ?? "";
  const rawBody = message.body ?? "";
  if (rawTitle.length === 0 && rawBody.length === 0) {
    return;
  }
  const title = rawTitle.length > 0 ? rawTitle : resolveFallbackNotificationTitle(context);
  const text = rawBody.length > 0 ? rawBody : " ";
  try {
    const id = resolveNotificationId(message.id);
    const slotType = presentation.banner
      ? notificationManager.SlotType.SERVICE_INFORMATION
      : notificationManager.SlotType.CONTENT_INFORMATION;
    const content: notificationManager.NotificationContent = {
      notificationContentType:
        notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
      normal: {
        title,
        text,
      },
    };
    // `banner: false, list: true` already uses silent CONTENT_INFORMATION on all API 20+
    // devices; muting a visible banner slot via `notificationFlags` requires API 23+
    // (on API 20-22 `notificationFlags` is read-only and SERVICE_INFORMATION plays sound).
    // Initialize `notificationFlags` in the object literal so API 20-22 SDKs do not reject
    // a property assignment with TS2540.
    const request: notificationManager.NotificationRequest =
      presentation.banner && !presentation.sound && deviceInfo.sdkApiVersion >= 23
        ? {
            id,
            notificationSlotType: slotType,
            content,
            notificationFlags: {
              soundEnabled: NOTIFICATION_FLAG_CLOSE,
              vibrationEnabled: NOTIFICATION_FLAG_CLOSE,
            },
          }
        : {
            id,
            notificationSlotType: slotType,
            content,
          };
    if (presentation.badge) {
      request.badgeNumber = 1;
    }
    if (message.id !== undefined && message.id.length > 0) {
      request.label = message.id;
    }
    if (message.threadId !== undefined && message.threadId.length > 0) {
      request.groupName = message.threadId;
    }
    const bundleName = context?.abilityInfo?.bundleName;
    const abilityName = context?.abilityInfo?.name;
    if (bundleName && abilityName) {
      try {
        request.wantAgent = await wantAgent.getWantAgent({
          wants: [
            {
              bundleName,
              abilityName,
              parameters: {
                "nsh.pushNotification": message.id ?? String(id),
                "nsh.pushPayload": message.payload,
              },
            },
          ],
          operationType: wantAgent.OperationType.START_ABILITY,
          requestCode: id,
          wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
        });
      } catch {}
    }
    await notificationManager.publish(request);
  } catch (error) {
    console.warn(
      `NSH push foreground notification publish failed: ${formatHmsPushError(error as Object)}`,
    );
  }
}

export function extractHmsPushMessage(payload: pushCommon.PushPayload): HmsParsedPushMessage {
  const raw = typeof payload?.data === "string" ? payload.data : "";
  let id: string | undefined = undefined;
  let threadId: string | undefined = undefined;
  let title: string | undefined = undefined;
  let body: string | undefined = undefined;
  if (raw.length > 0) {
    try {
      const parsed: ESObject = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as ParsedPushData;
        const notif =
          obj.notification && typeof obj.notification === "object"
            ? obj.notification
            : undefined;
        id =
          readOptionalId(notif?.notifyId) ??
          readOptionalId(obj.notifyId) ??
          readOptionalId(obj.msgId) ??
          readOptionalId(obj.id);
        threadId =
          readOptionalString(notif?.threadId) ??
          readOptionalString(notif?.thread_id) ??
          readOptionalString(notif?.group) ??
          readOptionalString(obj.threadId) ??
          readOptionalString(obj.thread_id);
        title = readOptionalString(notif?.title) ?? readOptionalString(obj.title);
        body = readOptionalString(notif?.body) ?? readOptionalString(obj.body);
      }
    } catch {
      // Non-JSON payload string; deliver raw payload as-is.
    }
  }
  return { id, threadId, title, body, payload: raw };
}

export class HmsPushProvider implements NshPushProvider {
  private readonly attached: Map<UIAbility, AttachedHmsAbility> = new Map();
  private listener?: NshPushListener;
  private defaultReceiverOwner?: UIAbility;
  private backgroundReceiverOwner?: UIAbility;

  setListener(listener?: NshPushListener): void {
    this.listener = listener;
  }

  isAvailable(): boolean {
    try {
      return canIUse("SystemCapability.Push.PushService");
    } catch {
      return false;
    }
  }

  async getToken(_context?: common.UIAbilityContext): Promise<string> {
    if (!this.isAvailable()) {
      throw new Error("pushService is not supported on this device");
    }
    try {
      return await pushService.getToken();
    } catch (error) {
      throw error as Error;
    }
  }

  private pickActiveEntry(preferred?: UIAbility): AttachedHmsAbility | undefined {
    if (preferred !== undefined) {
      const entry = this.attached.get(preferred);
      if (entry !== undefined) {
        return entry;
      }
    }
    const iterator = this.attached.values();
    const first = iterator.next();
    return first.done ? undefined : first.value;
  }

  private dispatchDefault(payload: pushCommon.PushPayload): void {
    const target = this.pickActiveEntry(this.defaultReceiverOwner);
    const listener = this.listener;
    if (target === undefined || listener === undefined) {
      return;
    }
    const parsed = extractHmsPushMessage(payload);
    const message: NshPushMessage = {
      id: parsed.id,
      threadId: parsed.threadId,
      payload: parsed.payload,
    };
    const presentation = listener.onNotification(message);
    void presentForegroundNotification(target.ability.context, parsed, presentation);
  }

  private dispatchBackground(payload: pushCommon.PushPayload): void {
    const target = this.pickActiveEntry(this.backgroundReceiverOwner);
    const listener = this.listener;
    if (target === undefined || listener === undefined) {
      return;
    }
    const parsed = extractHmsPushMessage(payload);
    listener.onBackground(
      {
        id: parsed.id,
        threadId: parsed.threadId,
        payload: parsed.payload,
      },
      (): void => {},
    );
  }

  private ensureDefaultReceiver(ability: UIAbility): void {
    if (this.defaultReceiverOwner !== undefined) {
      return;
    }
    try {
      pushService.receiveMessage("DEFAULT", ability, (payload: pushCommon.PushPayload): void => {
        this.dispatchDefault(payload);
      });
      this.defaultReceiverOwner = ability;
    } catch (error) {
      if (isDuplicateReceiveError(error as Object)) {
        // HMS keeps the process-wide receiver active; keep forwarding via live attached abilities.
        this.defaultReceiverOwner = ability;
      } else {
        console.warn(
          `NSH push receiveMessage(DEFAULT) failed: ${formatHmsPushError(error as Object)}`,
        );
      }
    }
  }

  private ensureBackgroundReceiver(ability: UIAbility): void {
    if (this.backgroundReceiverOwner !== undefined) {
      return;
    }
    try {
      pushService.receiveMessage(
        "BACKGROUND",
        ability,
        (payload: pushCommon.PushPayload): void => {
          this.dispatchBackground(payload);
        },
      );
      this.backgroundReceiverOwner = ability;
    } catch (error) {
      if (isDuplicateReceiveError(error as Object)) {
        this.backgroundReceiverOwner = ability;
      } else {
        console.warn(
          `NSH push receiveMessage(BACKGROUND) failed: ${formatHmsPushError(error as Object)}`,
        );
      }
    }
  }

  attachAbility(ability: UIAbility): () => void {
    if (!this.isAvailable()) {
      return (): void => {};
    }
    const previous = this.attached.get(ability);
    if (previous !== undefined) {
      if (previous.tokenCallback !== undefined) {
        try {
          pushService.off("tokenUpdate", previous.tokenCallback);
        } catch {}
        previous.tokenCallback = undefined;
      }
      this.attached.delete(ability);
    }

    const entry: AttachedHmsAbility = { ability };
    this.attached.set(ability, entry);

    const onTokenUpdate = (token: string): void => {
      if (this.attached.has(ability) && typeof token === "string" && token.length > 0) {
        this.listener?.onToken(token);
      }
    };
    try {
      pushService.on("tokenUpdate", ability, onTokenUpdate);
      entry.tokenCallback = onTokenUpdate;
    } catch (error) {
      console.warn(`NSH push on(tokenUpdate) failed: ${formatHmsPushError(error as Object)}`);
    }

    this.ensureDefaultReceiver(ability);
    this.ensureBackgroundReceiver(ability);

    return (): void => {
      const current = this.attached.get(ability);
      if (current !== entry) {
        return;
      }
      this.attached.delete(ability);
      if (current.tokenCallback !== undefined) {
        try {
          pushService.off("tokenUpdate", current.tokenCallback);
        } catch {}
        current.tokenCallback = undefined;
      }
      const survivor = this.pickActiveEntry();
      if (this.defaultReceiverOwner === ability) {
        this.defaultReceiverOwner = undefined;
        if (survivor !== undefined) {
          this.ensureDefaultReceiver(survivor.ability);
        }
      }
      if (this.backgroundReceiverOwner === ability) {
        this.backgroundReceiverOwner = undefined;
        if (survivor !== undefined) {
          this.ensureBackgroundReceiver(survivor.ability);
        }
      }
    };
  }
}
