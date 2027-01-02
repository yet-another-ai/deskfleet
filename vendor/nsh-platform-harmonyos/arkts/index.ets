import "./src/main/ets/core/NshHost";

export {
  NshCacheOptions,
  NshCapabilities,
  NshEnvironment,
  NshHostReply,
  NshNativeProperty,
  NshOptions,
  NshPackage,
  NshPackageInfo,
  NshReservedRegion,
  NshScrollHandle,
  NshSurface,
  NshTrust,
  getCapabilities,
  initLogging,
  onBackPressIntercept,
} from "libnsh_platform_harmonyos.so";
export { onAbilityWant, WantKind } from "./src/main/ets/core/NativeExtensions";
export { bindLaunchSurface, onLaunchWant } from "./src/main/ets/core/NativeLaunch";
export {
  onNotificationWant,
  onPushAbilityCreate,
  prepareWebEngine,
} from "./src/main/ets/core/NshFeatures";
export {
  onPrepareTerminationAsync,
  onPrepareToTerminateAsync,
} from "./src/main/ets/desktop/NativeDesktop";
export {
  NshPlatformProviders,
  NshPushForegroundPresentation,
  NshPushListener,
  NshPushMessage,
  NshPushProvider,
  NshShareAnchor,
  NshShareProvider,
  NshShareRequest,
  NshShareResult,
  NshSpeechAudioInfo,
  NshSpeechCreateParams,
  NshSpeechEngine,
  NshSpeechLanguageQuery,
  NshSpeechListener,
  NshSpeechProvider,
  NshSpeechProviderError,
  NshSpeechRecognitionResult,
  NshSpeechStartParams,
  NshTrashProvider,
  NshTrayGroupMenu,
  NshTrayIcon,
  NshTrayItem,
  NshTrayMenuAction,
  NshTrayMenuItem,
  NshTrayMenuItemOptions,
  NshTrayProvider,
  NshTrayQuickOperation,
  NshTraySubMenuItem,
  ResolvedPlatformProviders,
  getPlatformProviders,
  registerPlatformProviders,
} from "./src/main/ets/providers/PlatformProviders";
