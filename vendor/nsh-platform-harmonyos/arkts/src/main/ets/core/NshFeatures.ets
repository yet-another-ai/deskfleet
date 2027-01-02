import { common, UIAbility, Want } from "@kit.AbilityKit";
import { UIContext } from "@ohos.arkui.UIContext";
import { NativeClipboard } from "../features/NativeClipboard";
import { NativeEditors, syncActiveEditorImeCursor } from "../features/NativeEditors";
import { NativeLocation } from "../features/NativeLocation";
import {
  NativeNotifications,
  onNotificationWant as handleNotificationWant,
} from "../features/NativeNotifications";
import { NativePicker } from "../features/NativePicker";
import {
  NativePush,
  onPushAbilityCreate as handlePushAbilityCreate,
} from "../features/NativePush";
import { NativeShare } from "../features/NativeShare";
import { NativeSpeech } from "../features/NativeSpeech";
import {
  NativeCamera,
  isCameraPickerAvailable as isNativeCameraPickerAvailable,
} from "../features/NativeCamera";
import { NativePhotos } from "../features/NativePhotos";
import { NativeTray } from "../features/NativeTray";
import {
  NativeWebViews,
  prepareWebEngine as prepareWebEngineImpl,
} from "../features/NativeWebViews";
import {
  CameraDriver,
  ClipboardDriver,
  EditorsDriver,
  LocationDriver,
  NativeTrayHost,
  NotificationsDriver,
  PhotosDriver,
  PickerDriver,
  PushDriver,
  ShareDriver,
  SpeechDriver,
  TrayDriver,
  WebViewsDriver,
} from "./NshRuntimeTypes";

export function createEditors(): EditorsDriver | undefined {
  return new NativeEditors();
}

export function syncEditorImeCursor(): void {
  syncActiveEditorImeCursor();
}

export function createWebViews(): WebViewsDriver | undefined {
  return new NativeWebViews();
}

export function prepareWebEngine(): void {
  prepareWebEngineImpl();
}

export function createClipboard(ui: UIContext): ClipboardDriver | undefined {
  return new NativeClipboard(ui);
}

export function createNotifications(
  context: common.UIAbilityContext,
): NotificationsDriver | undefined {
  return new NativeNotifications(context);
}

export function onNotificationWant(want: Want, context?: common.UIAbilityContext): void {
  handleNotificationWant(want, context);
}

export function createPush(context: common.UIAbilityContext): PushDriver | undefined {
  return new NativePush(context);
}

export function onPushAbilityCreate(ability: UIAbility): void {
  handlePushAbilityCreate(ability);
}

export function createShare(): ShareDriver | undefined {
  return new NativeShare();
}

export function createSpeech(context: common.UIAbilityContext): SpeechDriver | undefined {
  return new NativeSpeech(context);
}

export function createLocation(context: common.UIAbilityContext): LocationDriver | undefined {
  return new NativeLocation(context);
}

export function createCamera(context: common.UIAbilityContext): CameraDriver | undefined {
  return new NativeCamera(context);
}

export function isCameraPickerAvailable(): boolean {
  return isNativeCameraPickerAvailable();
}

export function createPhotos(
  context: common.UIAbilityContext,
  onChange: () => void,
  onStateSync: (asked?: boolean, observing?: boolean) => void,
): PhotosDriver | undefined {
  return new NativePhotos(context, onChange, onStateSync);
}

export function createPicker(): PickerDriver | undefined {
  return new NativePicker();
}

export function createTray(
  context: common.UIAbilityContext,
  host: NativeTrayHost,
): TrayDriver | undefined {
  return new NativeTray(context, host);
}
