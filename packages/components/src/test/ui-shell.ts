import { createClientContainer } from "@deskfleet/client/core/container"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { createStaticPortsClientPlugin } from "@deskfleet/client/plugins/index"
import type { PortsApi } from "@deskfleet/client/ports"
import type { PluginDefinition } from "@deskfleet/client/sdk/index"
import {
  createUiShellContainer,
  pushScopedUiShell,
  uiShellInjectionKey,
  type UiShellHandle,
} from "../core/container.ts"

export interface TestUiShellOptions {
  readonly api: DeskfleetDesktopApi
  readonly ports?: PortsApi
  readonly clientPlugins?: readonly PluginDefinition[]
  readonly uiPlugins?: readonly PluginDefinition[]
}

export interface TestUiShellContext {
  readonly uiShell: UiShellHandle
  readonly provide: Record<PropertyKey, unknown>
  dispose(): Promise<void>
}

export async function createTestUiShell(options: TestUiShellOptions): Promise<TestUiShellContext> {
  const clientPlugins: PluginDefinition[] = [
    ...(options.ports ? [createStaticPortsClientPlugin(options.ports)] : []),
    ...(options.clientPlugins ?? []),
  ]
  const clientHandle = createClientContainer({
    api: options.api,
    plugins: clientPlugins,
  })
  await clientHandle.start()

  const uiShell = createUiShellContainer({
    parent: clientHandle.container,
    ...(options.uiPlugins ? { plugins: options.uiPlugins } : {}),
  })
  await uiShell.start()
  const popScoped = pushScopedUiShell(uiShell)

  return {
    uiShell,
    provide: {
      [uiShellInjectionKey as symbol]: uiShell,
    },
    async dispose() {
      popScoped()
      await uiShell.dispose()
      await clientHandle.dispose()
    },
  }
}
