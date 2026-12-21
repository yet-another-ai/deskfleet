import { CLIENT_CORE_PRIVATE_KEYS } from "@deskfleet/client/core/keys"
import { assertValidPluginId, uiShellOwner } from "@deskfleet/client/core/owner"
import {
  mountPlugin,
  startPluginContainers,
  type PluginBoundary,
  type PluginDefinition,
} from "@deskfleet/client/core/plugin-host"
import { getClientContainer } from "@deskfleet/client/platform"
import { resolveActiveThemeEntry } from "@deskfleet/client/seasonal"
import { CLIENT_SYSTEM_SDK_KEYS } from "@deskfleet/client/sdk/system/index"
import {
  createContainer,
  createNoopLogger,
  dispose,
  peek,
  provide,
  start,
  stop,
  type Container,
  type Logger,
} from "injeca"
import {
  hasInjectionContext,
  inject,
  shallowRef,
  type App,
  type InjectionKey,
} from "vue"
import {
  commentsSdkKey,
  type CommentOriginContribution,
  type CommentsSdk,
} from "../sdk/comments.ts"
import {
  themeSdkKey,
  type ThemeSdk,
  type UiThemeContribution,
} from "../sdk/themes.ts"
import {
  systemWindowsKey,
  UI_SYSTEM_SDK_KEYS,
  type SystemDynamicWindowHostRegistration,
  type SystemStaticWindowRegistration,
} from "../sdk/system/index.ts"
import {
  windowsSdkKey,
  type CustomWindowContribution,
  type DispatchedCustomWindowRequest,
  type OpenCustomWindowRequest,
  type WindowHostContext,
} from "../sdk/windows.ts"
import {
  UI_CORE_PRIVATE_KEYS,
  uiShellStateCoreKey,
  type ActiveWindowHostRecord,
  type UiShellRegistryState,
} from "./keys.ts"

export const UI_PLUGIN_BOUNDARY: PluginBoundary = {
  corePrivateKeys: [...CLIENT_CORE_PRIVATE_KEYS, ...UI_CORE_PRIVATE_KEYS],
  systemSdkKeys: [...CLIENT_SYSTEM_SDK_KEYS, ...UI_SYSTEM_SDK_KEYS],
}

export interface CreateUiShellOptions {
  readonly parent?: Container
  readonly mode?: "main" | "preview" | "auth"
  readonly plugins?: readonly PluginDefinition[]
  readonly logger?: Logger
}

export interface UiShellHandle {
  readonly container: Container
  /** Populated during `start()` once builtin or explicit plugins are mounted. */
  readonly pluginContainers: readonly Container[]
  readonly state: UiShellRegistryState
  start(): Promise<void>
  stop(): Promise<void>
  dispose(): Promise<void>
}

export const uiShellInjectionKey: InjectionKey<UiShellHandle> = Symbol("deskfleet.uiShell")

let defaultUiShell: UiShellHandle | undefined
let ownedFallbackUiShell: UiShellHandle | undefined
const scopedUiShellStack: UiShellHandle[] = []

function matchesWindowTarget(
  ctx: WindowHostContext,
  target: OpenCustomWindowRequest["target"],
): boolean {
  if (!target) return true
  if (target.scopeId && target.scopeId !== ctx.scopeId) return false
  if (target.sessionId && target.sessionId !== ctx.sessionId) return false
  if (target.machineId && target.machineId !== ctx.machine?.id) return false
  return true
}

function createRegistryState(): UiShellRegistryState {
  return {
    systemStaticWindows: shallowRef<readonly SystemStaticWindowRegistration[]>([]),
    systemDynamicWindowHosts: shallowRef<readonly SystemDynamicWindowHostRegistration[]>([]),
    customWindows: shallowRef<readonly CustomWindowContribution[]>([]),
    activeWindowHosts: shallowRef<readonly ActiveWindowHostRecord[]>([]),
    lastWindowOpenRequest: shallowRef<DispatchedCustomWindowRequest | undefined>(),
    commentOrigins: shallowRef<readonly CommentOriginContribution[]>([]),
    themes: shallowRef<readonly UiThemeContribution[]>([]),
  }
}

export function createUiShellContainer(options: CreateUiShellOptions = {}): UiShellHandle {
  const logger = options.logger ?? createNoopLogger()
  const parent = options.parent ?? getClientContainer()
  const container = createContainer({
    parent,
    owner: uiShellOwner(options.mode ?? "main"),
    logger,
  })
  const state = createRegistryState()
  let nextOpenRequestId = 1

  provide(container, uiShellStateCoreKey, () => state)

  provide(container, systemWindowsKey, {
    dependsOn: { state: uiShellStateCoreKey },
    build({ dependsOn }) {
      return {
        registerStaticWindow(window) {
          assertValidPluginId(window.id)
          dependsOn.state.systemStaticWindows.value = [
            ...dependsOn.state.systemStaticWindows.value.filter(entry => entry.id !== window.id),
            window,
          ]
          return () => {
            dependsOn.state.systemStaticWindows.value =
              dependsOn.state.systemStaticWindows.value.filter(entry => entry !== window)
          }
        },
        registerDynamicHost(host) {
          assertValidPluginId(host.id)
          dependsOn.state.systemDynamicWindowHosts.value = [
            ...dependsOn.state.systemDynamicWindowHosts.value.filter(entry => entry.id !== host.id),
            host,
          ]
          return () => {
            dependsOn.state.systemDynamicWindowHosts.value =
              dependsOn.state.systemDynamicWindowHosts.value.filter(entry => entry !== host)
          }
        },
      }
    },
  })

  provide(container, windowsSdkKey, {
    dependsOn: { state: uiShellStateCoreKey },
    build({ dependsOn }) {
      const findMatchingHost = (
        windowDef: CustomWindowContribution | undefined,
        target?: OpenCustomWindowRequest["target"],
      ): WindowHostContext | undefined => {
        for (let i = dependsOn.state.activeWindowHosts.value.length - 1; i >= 0; i--) {
          const ctx = dependsOn.state.activeWindowHosts.value[i]!.context.value
          if (!ctx || !matchesWindowTarget(ctx, target)) continue
          if (windowDef?.when && !windowDef.when(ctx)) continue
          return ctx
        }
        return undefined
      }

      return {
        lastOpenRequest: dependsOn.state.lastWindowOpenRequest,
        registerWindow(windowDef) {
          assertValidPluginId(windowDef.id)
          dependsOn.state.customWindows.value = [
            ...dependsOn.state.customWindows.value.filter(entry => entry.id !== windowDef.id),
            windowDef,
          ]
          return () => {
            dependsOn.state.customWindows.value =
              dependsOn.state.customWindows.value.filter(entry => entry !== windowDef)
          }
        },
        isAvailable(windowId, target) {
          if (!windowId) return Boolean(findMatchingHost(undefined, target))
          const windowDef = dependsOn.state.customWindows.value.find(entry => entry.id === windowId)
          return Boolean(windowDef && findMatchingHost(windowDef, target))
        },
        openWindow(request) {
          const windowDef = dependsOn.state.customWindows.value.find(entry => entry.id === request.windowId)
          if (!windowDef || !findMatchingHost(windowDef, request.target)) return false
          const resolved = windowDef.resolveOpenState
            ? windowDef.resolveOpenState({
                title: request.title,
                params: request.params,
              })
            : {
                title: request.title || undefined,
                params: { ...request.params },
              }
          if (!resolved) return false
          dependsOn.state.lastWindowOpenRequest.value = {
            id: nextOpenRequestId++,
            windowId: windowDef.id,
            target: request.target,
            title: resolved.title || undefined,
            params: resolved.params,
          }
          return true
        },
      }
    },
  })

  provide(container, commentsSdkKey, {
    dependsOn: { state: uiShellStateCoreKey },
    build({ dependsOn }): CommentsSdk {
      return {
        origins: dependsOn.state.commentOrigins,
        registerOrigin(contribution) {
          assertValidPluginId(contribution.id)
          dependsOn.state.commentOrigins.value = [
            ...dependsOn.state.commentOrigins.value.filter(entry => entry.id !== contribution.id),
            contribution,
          ]
          return () => {
            dependsOn.state.commentOrigins.value =
              dependsOn.state.commentOrigins.value.filter(entry => entry !== contribution)
          }
        },
        resolveOrigin(originId) {
          return originId ? dependsOn.state.commentOrigins.value.find(entry => entry.id === originId) : undefined
        },
      }
    },
  })

  provide(container, themeSdkKey, {
    dependsOn: { state: uiShellStateCoreKey },
    build({ dependsOn }): ThemeSdk {
      return {
        themes: dependsOn.state.themes,
        registerTheme(contribution) {
          assertValidPluginId(contribution.id)
          dependsOn.state.themes.value = [
            ...dependsOn.state.themes.value.filter(entry => entry.id !== contribution.id),
            contribution,
          ]
          return () => {
            dependsOn.state.themes.value =
              dependsOn.state.themes.value.filter(entry => entry !== contribution)
          }
        },
        resolveActive(preference, date) {
          return resolveActiveThemeEntry(dependsOn.state.themes.value, preference, date)
        },
      }
    },
  })

  // Defer the builtin plugin module graph (ports UI → recoverable async → spring)
  // until `start()` so renderer test setup can import this container without
  // evaluating real Vue ahead of vapor directive mocks.
  const pluginContainers: Container[] = []
  let pluginsMounted = false

  return {
    container,
    pluginContainers,
    state,
    async start() {
      if (!pluginsMounted) {
        const plugins = options.plugins ?? (await import("../plugins/index.ts")).builtinUiPlugins
        for (const plugin of plugins) {
          pluginContainers.push(mountPlugin(container, plugin, UI_PLUGIN_BOUNDARY, { logger }))
        }
        pluginsMounted = true
      }
      await start(container)
      await startPluginContainers(container, pluginContainers)
    },
    async stop() {
      await stop(container)
    },
    async dispose() {
      await dispose(container)
    },
  }
}

export function provideUiShell(app: App, handle: UiShellHandle): void {
  app.provide(uiShellInjectionKey, handle)
}

export function configureDefaultUiShell(handle: UiShellHandle | undefined): void {
  if (ownedFallbackUiShell && ownedFallbackUiShell !== handle) {
    void ownedFallbackUiShell.dispose()
    ownedFallbackUiShell = undefined
  }
  defaultUiShell = handle
}

export function pushScopedUiShell(handle: UiShellHandle): () => void {
  scopedUiShellStack.push(handle)
  return () => {
    const index = scopedUiShellStack.lastIndexOf(handle)
    if (index >= 0) scopedUiShellStack.splice(index, 1)
  }
}

export function getActiveUiShell(): UiShellHandle | undefined {
  if (hasInjectionContext()) {
    const injected = inject(uiShellInjectionKey, undefined)
    if (injected) return injected
  }
  return scopedUiShellStack.at(-1) ?? defaultUiShell
}

export function useUiShell(): UiShellHandle {
  const active = getActiveUiShell()
  if (active) return active
  const fallback = createUiShellContainer()
  ownedFallbackUiShell = fallback
  defaultUiShell = fallback
  void fallback.start()
  return fallback
}

export function getActiveCommentsSdk(
  shell: UiShellHandle | undefined = getActiveUiShell(),
): CommentsSdk | undefined {
  if (!shell) return undefined
  const resolved = peek(shell.container, commentsSdkKey)
  return resolved.kind === "resolved" ? resolved.value : undefined
}

export function getActiveThemeSdk(
  shell: UiShellHandle | undefined = getActiveUiShell(),
): ThemeSdk | undefined {
  if (!shell) return undefined
  const resolved = peek(shell.container, themeSdkKey)
  return resolved.kind === "resolved" ? resolved.value : undefined
}
