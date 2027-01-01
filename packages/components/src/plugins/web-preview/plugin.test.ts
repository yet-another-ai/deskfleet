import { CLIENT_CORE_PRIVATE_KEYS } from "@deskfleet/client/core/keys"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { getClient } from "@deskfleet/client/platform"
import type { PortsApi } from "@deskfleet/client/ports"
import { CLIENT_SYSTEM_SDK_KEYS } from "@deskfleet/client/sdk/system/index"
import { mount } from "@vue/test-utils"
import { graph, peek, stop } from "injeca"
import { computed, defineComponent, h } from "vue"
import { afterEach, expect, test } from "vitest"
import { UI_CORE_PRIVATE_KEYS, uiShellStateCoreKey } from "../../core/keys.ts"
import {
  defineUiPlugin,
  portsApiKey,
  useOptionalPluginService,
  usePluginService,
  windowsSdkKey,
  type PluginDefinition,
  type WindowHostContext,
} from "../../sdk/index.ts"
import { systemWindowsKey, UI_SYSTEM_SDK_KEYS } from "../../sdk/system/index.ts"
import { sessionId } from "../../test/catalog.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import { webPreviewUiPlugin } from "./plugin.ts"

const stubPorts: PortsApi = {
  start: async () => ({
    id: "fwd-1",
    target: { teamId: "1", machineId: "1" },
    targetHost: "localhost",
    targetPort: 5173,
    localHost: "127.0.0.1",
    localPort: 41234,
  }),
  stop: async () => {},
  list: async () => [],
}

const sampleSessionHostContext: WindowHostContext = {
  surface: "session",
  scopeId: sessionId,
  sessionId,
  platform: "darwin",
  mobile: false,
  machine: {
    id: "machine-1",
    name: "Dev Machine",
    local: false,
    online: true,
    currentTarget: true,
    teamId: "1",
  },
}

const sampleMachineHostContext: WindowHostContext = {
  surface: "machine",
  scopeId: "1:machine-1",
  platform: "linux",
  mobile: false,
  machine: {
    id: "machine-1",
    name: "Dev Machine",
    local: false,
    online: true,
    currentTarget: true,
    teamId: "1",
  },
}

let activeShell: TestUiShellContext | undefined

afterEach(async () => {
  await activeShell?.dispose()
  activeShell = undefined
})

test("isolates core-private and system SDK keys from user-level webPreviewUiPlugin", async () => {
  expect(webPreviewUiPlugin.builtin).toBe(false)

  const api: DeskfleetDesktopApi = { ...getClient(), platform: "linux", mobile: false }
  activeShell = await createTestUiShell({
    api,
    ports: stubPorts,
    uiPlugins: [webPreviewUiPlugin],
  })

  const webPreviewContainer = activeShell.uiShell.pluginContainers[0]!
  for (const key of [
    ...CLIENT_CORE_PRIVATE_KEYS,
    ...CLIENT_SYSTEM_SDK_KEYS,
    ...UI_CORE_PRIVATE_KEYS,
    ...UI_SYSTEM_SDK_KEYS,
  ]) {
    expect(peek(webPreviewContainer, key).kind).toBe("missing")
  }

  expect(peek(webPreviewContainer, windowsSdkKey).kind).toBe("resolved")
  expect(peek(webPreviewContainer, portsApiKey).kind).toBe("resolved")
})

test("view() scopes usePluginService inside Vue components to the plugin's isolated child container", async () => {
  let WrappedProbe: ReturnType<typeof defineComponent> | undefined
  let resolvedPorts: PortsApi | undefined
  let leakedCore: unknown = "unset"
  let leakedSystem: unknown = "unset"

  const probeUserPlugin: PluginDefinition = defineUiPlugin("probe-user", (_container, { view }) => {
    WrappedProbe = view(defineComponent(() => {
      resolvedPorts = usePluginService(portsApiKey)
      leakedCore = useOptionalPluginService(uiShellStateCoreKey)
      leakedSystem = useOptionalPluginService(systemWindowsKey)
      return () => h("div")
    }))
  })

  const api: DeskfleetDesktopApi = { ...getClient(), platform: "linux", mobile: false }
  activeShell = await createTestUiShell({
    api,
    ports: stubPorts,
    uiPlugins: [probeUserPlugin],
  })

  const wrapper = mount(WrappedProbe!, {
    global: { provide: activeShell.provide },
  })
  expect(resolvedPorts).toBe(stubPorts)
  expect(leakedCore).toBeUndefined()
  expect(leakedSystem).toBeUndefined()
  wrapper.unmount()
})

test("activates conversationLink on pure Web via optional(portsApiKey) while keeping Web Preview panels unavailable", async () => {
  const api: DeskfleetDesktopApi = { ...getClient(), platform: "web", mobile: false }
  activeShell = await createTestUiShell({
    api,
    uiPlugins: [webPreviewUiPlugin],
  })
  activeShell.uiShell.state.activeWindowHosts.value = [
    { id: Symbol("host"), context: computed(() => ({ ...sampleSessionHostContext, platform: "web" })) },
  ]

  const units = graph(activeShell.uiShell.container).units()
  const webPreviewUnit = units.find(unit => unit.owner.kind === "plugin" && unit.owner.pluginId === "web-preview")
  expect(webPreviewUnit?.phase).toBe("running")

  const windowsResult = peek(activeShell.uiShell.container, windowsSdkKey)
  if (windowsResult.kind !== "resolved") throw new Error("Expected windowsSdkKey to resolve")
  const windowsSdk = windowsResult.value

  expect(windowsSdk.isAvailable("web-preview", { sessionId })).toBe(false)
  expect(
    windowsSdk.openWindow({
      windowId: "web-preview",
      target: { sessionId },
      params: { url: "http://localhost:5173" },
    }),
  ).toBe(false)

  const registered = activeShell.uiShell.state.customWindows.value.find(w => w.id === "web-preview")
  expect(registered?.conversationLink?.canHandle("http://localhost:5173/app")).toBe(true)
  expect(registered?.conversationLink?.canHandle("https://example.com")).toBe(false)
})

test("registers web-preview custom window for both Session and Machine control surfaces and unregisters on stop", async () => {
  const api: DeskfleetDesktopApi = { ...getClient(), platform: "darwin", mobile: false }
  activeShell = await createTestUiShell({
    api,
    ports: stubPorts,
    uiPlugins: [webPreviewUiPlugin],
  })
  activeShell.uiShell.state.activeWindowHosts.value = [
    { id: Symbol("session-host"), context: computed(() => sampleSessionHostContext) },
    { id: Symbol("machine-host"), context: computed(() => sampleMachineHostContext) },
  ]

  const windowsResult = peek(activeShell.uiShell.container, windowsSdkKey)
  if (windowsResult.kind !== "resolved") throw new Error("Expected windowsSdkKey to resolve")
  const windowsSdk = windowsResult.value

  expect(windowsSdk.isAvailable("web-preview", { sessionId })).toBe(true)
  expect(windowsSdk.isAvailable("web-preview", { machineId: "machine-1" })).toBe(true)

  expect(
    windowsSdk.openWindow({
      windowId: "web-preview",
      target: { sessionId },
      params: { url: "5173/docs" },
    }),
  ).toBe(true)
  expect(windowsSdk.lastOpenRequest.value).toMatchObject({
    windowId: "web-preview",
    target: { sessionId },
    title: "localhost:5173",
    params: { url: "http://localhost:5173/docs" },
  })
  expect(
    windowsSdk.openWindow({
      windowId: "web-preview",
      target: { sessionId },
      params: { url: "https://localhost:5173/secure" },
    }),
  ).toBe(true)
  expect(windowsSdk.lastOpenRequest.value).toMatchObject({
    windowId: "web-preview",
    target: { sessionId },
    title: "localhost:5173",
    params: { url: "https://localhost:5173/secure" },
  })
  expect(
    windowsSdk.openWindow({
      windowId: "web-preview",
      target: { machineId: "machine-1" },
      title: "Vite Dev",
      params: { url: "5173" },
    }),
  ).toBe(true)
  expect(windowsSdk.lastOpenRequest.value?.title).toBe("Vite Dev")
  expect(
    windowsSdk.openWindow({
      windowId: "web-preview",
      target: { sessionId },
      params: { url: "https://example.com" },
    }),
  ).toBe(false)

  const registered = activeShell.uiShell.state.customWindows.value.find(w => w.id === "web-preview")
  expect(registered?.conversationLink?.canHandle("http://localhost:5173/app")).toBe(true)
  expect(registered?.conversationLink?.canHandle("https://localhost:8443/app")).toBe(true)
  expect(registered?.conversationLink?.canHandle("https://example.com")).toBe(false)

  await stop(activeShell.uiShell.pluginContainers[0]!)
  expect(windowsSdk.isAvailable("web-preview", { sessionId })).toBe(false)
})
