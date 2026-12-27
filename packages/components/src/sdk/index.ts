import type { PluginDefinition } from "@deskfleet/client/sdk/index"
import { createUiPluginViewHelper, type UiPluginSetup } from "./vue.ts"

export type { PluginDefinition }
export {
  appIconApiKey,
  assertValidPluginId,
  devicePermissionsApiKey,
  incomingShareApiKey,
  pluginClientEventaKey,
  pluginEventPrefix,
  pluginStorageKey,
  portsApiKey,
  terminalKeyboardApiKey,
  type KeyValueStorageLike,
  type PluginApiMethods,
  type PluginClientEventa,
  type PluginStorage,
} from "@deskfleet/client/sdk/index"
export {
  createUiPluginViewHelper,
  pluginContainerInjectionKey,
  useOptionalPluginService,
  usePluginService,
  wrapPluginComponent,
  type UiPluginContext,
  type UiPluginSetup,
  type UiPluginViewHelper,
} from "./vue.ts"
export {
  commentsSdkKey,
  type CommentNormalizationContext,
  type CommentOriginContribution,
  type CommentOriginLocateContext,
  type CommentsSdk,
} from "./comments.ts"
export {
  previewSdkKey,
  type OpenPreviewWindowOptions,
  type PreviewCommentNormalizationContext,
  type PreviewCommentSpec,
  type PreviewContribution,
  type PreviewFormatSpec,
  type PreviewMarkdownSpec,
  type PreviewSdk,
  type PreviewViewerPluginProps,
  type PreviewWindowPayload,
  type ResourceWindowItem,
} from "./preview.ts"
export {
  themeSdkKey,
  type ThemeSdk,
  type UiThemeContribution,
} from "./themes.ts"
export {
  windowsSdkKey,
  type CustomWindowContribution,
  type CustomWindowPanelProps,
  type DispatchedCustomWindowRequest,
  type OpenCustomWindowRequest,
  type WindowConversationLinkHandler,
  type WindowHostContext,
  type WindowInstanceEntry,
  type WindowInstanceState,
  type WindowMachineTarget,
  type WindowsSdk,
  type WindowSurfaceKind,
  type WindowTextGetter,
} from "./windows.ts"

export function defineUiPlugin(
  id: string,
  setup: UiPluginSetup,
): PluginDefinition {
  return {
    id,
    surface: "ui",
    builtin: false,
    setup(container) {
      setup(container, { view: createUiPluginViewHelper(container) })
    },
  }
}

export function defineSystemUiPlugin(
  id: string,
  setup: UiPluginSetup,
): PluginDefinition {
  return {
    id,
    surface: "ui",
    builtin: true,
    setup(container) {
      setup(container, { view: createUiPluginViewHelper(container) })
    },
  }
}
