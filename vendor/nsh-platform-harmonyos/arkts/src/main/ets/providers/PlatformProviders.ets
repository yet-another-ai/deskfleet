import { HmsPushProvider } from "./HmsPushProvider";
import { HmsShareProvider } from "./HmsShareProvider";
import { HmsSpeechProvider } from "./HmsSpeechProvider";
import { HmsTrashProvider } from "./HmsTrashProvider";
import { HmsTrayProvider } from "./HmsTrayProvider";
import {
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
  UnsupportedPushProvider,
  UnsupportedShareProvider,
  UnsupportedSpeechProvider,
  UnsupportedTrashProvider,
  UnsupportedTrayProvider,
  defaultMapSpeechError,
} from "./PlatformProviderTypes";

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
  UnsupportedPushProvider,
  UnsupportedShareProvider,
  UnsupportedSpeechProvider,
  UnsupportedTrashProvider,
  UnsupportedTrayProvider,
  defaultMapSpeechError,
};

const defaultProviders: ResolvedPlatformProviders = {
  share: new HmsShareProvider(),
  trash: new HmsTrashProvider(),
  speech: new HmsSpeechProvider(),
  tray: new HmsTrayProvider(),
  push: new HmsPushProvider(),
};

const customProviders: NshPlatformProviders = {};

export function registerPlatformProviders(providers: NshPlatformProviders): void {
  if (providers.share !== undefined) {
    customProviders.share = providers.share;
  }
  if (providers.trash !== undefined) {
    customProviders.trash = providers.trash;
  }
  if (providers.speech !== undefined) {
    customProviders.speech = providers.speech;
  }
  if (providers.tray !== undefined) {
    customProviders.tray = providers.tray;
  }
  if (providers.push !== undefined) {
    customProviders.push = providers.push;
  }
}

export function getPlatformProviders(): ResolvedPlatformProviders {
  return {
    share: customProviders.share ?? defaultProviders.share,
    trash: customProviders.trash ?? defaultProviders.trash,
    speech: customProviders.speech ?? defaultProviders.speech,
    tray: customProviders.tray ?? defaultProviders.tray,
    push: customProviders.push ?? defaultProviders.push,
  };
}
