import { CLIENT_CORE_PRIVATE_KEYS } from "@deskfleet/client/core/keys"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { AndroidEmulatorSummary, DesktopMediaApi } from "@deskfleet/client/desktop-media"
import { getClient } from "@deskfleet/client/platform"
import { CLIENT_SYSTEM_SDK_KEYS } from "@deskfleet/client/sdk/system/index"
import { flushPromises, mount } from "@vue/test-utils"
import { peek } from "injeca"
import { createPinia } from "pinia"
import { computed } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import { UI_CORE_PRIVATE_KEYS } from "../../core/keys.ts"
import { i18n } from "../../i18n/index.ts"
import { windowsSdkKey, type WindowHostContext } from "../../sdk/index.ts"
import { UI_SYSTEM_SDK_KEYS } from "../../sdk/system/index.ts"
import { sessionId } from "../../test/catalog.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import SessionAndroidPreviewPanel from "./SessionAndroidPreviewPanel.vue"
import { androidPreviewUiPlugin } from "./plugin.ts"

const sampleSessionContext: WindowHostContext = {
  surface: "session",
  scopeId: sessionId,
  sessionId,
  platform: "web",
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
let activeWrapper: ReturnType<typeof mount> | undefined

afterEach(async () => {
  activeWrapper?.unmount()
  activeWrapper = undefined
  await activeShell?.dispose()
  activeShell = undefined
})

test("isolates core-private and system SDK keys and activates on pure Web without portsApiKey", async () => {
  expect(androidPreviewUiPlugin.builtin).toBe(false)

  const api: DeskfleetDesktopApi = { ...getClient(), platform: "web", mobile: false }
  activeShell = await createTestUiShell({
    api,
    uiPlugins: [androidPreviewUiPlugin],
  })

  const pluginContainer = activeShell.uiShell.pluginContainers[0]!
  for (const key of [
    ...CLIENT_CORE_PRIVATE_KEYS,
    ...CLIENT_SYSTEM_SDK_KEYS,
    ...UI_CORE_PRIVATE_KEYS,
    ...UI_SYSTEM_SDK_KEYS,
  ]) {
    expect(peek(pluginContainer, key).kind).toBe("missing")
  }
  expect(peek(pluginContainer, windowsSdkKey).kind).toBe("resolved")

  activeShell.uiShell.state.activeWindowHosts.value = [
    { id: Symbol("session-host"), context: computed(() => sampleSessionContext) },
  ]
  const windowsResult = peek(activeShell.uiShell.container, windowsSdkKey)
  if (windowsResult.kind !== "resolved") throw new Error("Expected windowsSdkKey to resolve")
  const windowsSdk = windowsResult.value
  expect(windowsSdk.isAvailable("android-preview", { sessionId })).toBe(true)
  expect(
    windowsSdk.openWindow({
      windowId: "android-preview",
      target: { sessionId },
      params: { emulatorId: "DeskFleet_API35_arm64" },
    }),
  ).toBe(true)
  expect(windowsSdk.lastOpenRequest.value).toMatchObject({
    windowId: "android-preview",
    target: { sessionId },
    title: "DeskFleet_API35_arm64",
    params: { emulatorId: "DeskFleet_API35_arm64" },
  })
})

test("lists running and stopped AVDs, starts a stopped AVD, and triggers navigation actions", async () => {
  const running: AndroidEmulatorSummary = {
    id: "DeskFleet_API35_arm64",
    name: "DeskFleet API 35 arm64",
    running: true,
    pid: 89327,
    serial: "emulator-5554",
    grpcPort: 8554,
    width: 1080,
    height: 2400,
    codecs: ["h264"],
  }
  const stopped: AndroidEmulatorSummary = {
    id: "Pixel_3_XL_31",
    name: "Pixel 3 XL 31",
    running: false,
    width: 1440,
    height: 2960,
    codecs: ["h264"],
  }

  let list = [running, stopped]
  const startAndroidEmulator = vi.fn(async (id: string) => {
    const started: AndroidEmulatorSummary = { ...stopped, id, running: true, grpcPort: 8556 }
    list = [running, started]
    return started
  })
  const androidEmulatorAction = vi.fn(async () => {})
  const stopAndroidEmulator = vi.fn(async () => {
    list = [stopped]
  })
  const desktop: DesktopMediaApi = {
    target: async () => ({ id: "machine-1", name: "Dev Machine", online: true, desktop: true }),
    capabilities: async () => ({ displays: [], audio: false }),
    androidEmulators: async () => list,
    startAndroidEmulator,
    stopAndroidEmulator,
    androidEmulatorAction,
    daemonVersion: async () => "0.37.0",
    offer: async () => ({ sdp: "" }),
    candidate: async () => {},
    start: async () => {},
    close: async () => {},
    onEvent: () => () => {},
  }

  const wrapper = activeWrapper = mount(SessionAndroidPreviewPanel, {
    props: {
      hostMachine: sampleSessionContext.machine,
      desktop,
    },
    global: {
      plugins: [createPinia(), i18n],
    },
  })

  await flushPromises()
  expect(wrapper.find('[data-android-emulator-item="DeskFleet_API35_arm64"]').exists()).toBe(true)
  expect(wrapper.find('[data-android-emulator-item="Pixel_3_XL_31"]').exists()).toBe(true)

  await wrapper.get('[data-android-emulator-item="Pixel_3_XL_31"]').trigger("click")
  await flushPromises()
  expect(startAndroidEmulator).toHaveBeenCalledWith("Pixel_3_XL_31")

  await wrapper.get('[data-android-action="back"]').trigger("click")
  await flushPromises()
  expect(androidEmulatorAction).toHaveBeenCalledWith("Pixel_3_XL_31", "back")

  await wrapper.get('[data-android-preview-stop]').trigger("click")
  await flushPromises()
  expect(stopAndroidEmulator).toHaveBeenCalledWith("Pixel_3_XL_31")
})

test("does not list or stream emulators while the preview tab is inactive", async () => {
  const androidEmulators = vi.fn(async () => [])
  const desktop: DesktopMediaApi = {
    target: async () => ({ id: "machine-1", name: "Dev Machine", online: true, desktop: true }),
    capabilities: async () => ({ displays: [], audio: false }),
    androidEmulators,
    daemonVersion: async () => "0.37.0",
    offer: async () => ({ sdp: "" }),
    candidate: async () => {},
    start: async () => {},
    close: async () => {},
    onEvent: () => () => {},
  }

  const wrapper = activeWrapper = mount(SessionAndroidPreviewPanel, {
    props: {
      hostMachine: sampleSessionContext.machine,
      desktop,
      active: false,
    },
    global: {
      plugins: [createPinia(), i18n],
    },
  })

  await flushPromises()
  expect(androidEmulators).not.toHaveBeenCalled()
  await wrapper.setProps({ active: true })
  await flushPromises()
  expect(androidEmulators).toHaveBeenCalled()
})

test("surfaces Android SDK discovery errors visibly instead of hiding them behind empty state", async () => {
  const sdkError = "Android SDK not found. Install the Android SDK and emulator package or set ANDROID_HOME."
  const desktop: DesktopMediaApi = {
    target: async () => ({ id: "machine-1", name: "Dev Machine", online: true, desktop: true }),
    capabilities: async () => ({ displays: [], audio: false }),
    androidEmulators: async () => { throw new Error(sdkError) },
    daemonVersion: async () => "0.37.0",
    offer: async () => ({ sdp: "" }),
    candidate: async () => {},
    start: async () => {},
    close: async () => {},
    onEvent: () => () => {},
  }

  const wrapper = activeWrapper = mount(SessionAndroidPreviewPanel, {
    props: {
      hostMachine: sampleSessionContext.machine,
      desktop,
    },
    global: {
      plugins: [createPinia(), i18n],
    },
  })

  await flushPromises()
  const notice = wrapper.find("[data-error-notice]")
  expect(notice.exists()).toBe(true)
  expect(notice.text()).toContain(sdkError)
  expect(wrapper.text()).not.toContain(i18n.global.t("androidPreview.noEmulators"))
})

test("recovers from an SDK discovery error when retry succeeds and shows empty state when SDK has no AVDs", async () => {
  let failFirst = true
  const desktop: DesktopMediaApi = {
    target: async () => ({ id: "machine-1", name: "Dev Machine", online: true, desktop: true }),
    capabilities: async () => ({ displays: [], audio: false }),
    androidEmulators: async () => {
      if (failFirst) {
        failFirst = false
        throw new Error("Android Emulator binary not found at '/bad/emulator'. Check ANDROID_HOME.")
      }
      return []
    },
    daemonVersion: async () => "0.37.0",
    offer: async () => ({ sdp: "" }),
    candidate: async () => {},
    start: async () => {},
    close: async () => {},
    onEvent: () => () => {},
  }

  const wrapper = activeWrapper = mount(SessionAndroidPreviewPanel, {
    props: {
      hostMachine: sampleSessionContext.machine,
      desktop,
    },
    global: {
      plugins: [createPinia(), i18n],
    },
  })

  await flushPromises()
  expect(wrapper.get("[data-error-notice]").text()).toContain("Check ANDROID_HOME.")

  await wrapper.get("[data-android-preview-retry]").trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
  expect(wrapper.text()).toContain(i18n.global.t("androidPreview.noEmulators"))
})

test("does not let a stale relayDeniedReason override a subsequent SDK discovery error", async () => {
  const running: AndroidEmulatorSummary = {
    id: "DeskFleet_API35_arm64",
    name: "DeskFleet API 35 arm64",
    running: true,
    pid: 89327,
    serial: "emulator-5554",
    grpcPort: 8554,
    width: 1080,
    height: 2400,
    codecs: ["h264"],
  }
  const sdkError = "Android SDK not found. Install the Android SDK and emulator package or set ANDROID_HOME."
  let callCount = 0
  const desktop: DesktopMediaApi = {
    target: async () => ({ id: "machine-1", name: "Dev Machine", online: true, desktop: true }),
    capabilities: async () => ({ displays: [], audio: false }),
    androidEmulators: async () => {
      callCount += 1
      if (callCount === 1) return [running]
      throw new Error(sdkError)
    },
    daemonVersion: async () => "0.37.0",
    offer: async () => { throw new Error("relay denied") },
    connectionFailureReason: () => "turn_quota_exhausted",
    candidate: async () => {},
    start: async () => {},
    close: async () => {},
    onEvent: () => () => {},
  }

  const wrapper = activeWrapper = mount(SessionAndroidPreviewPanel, {
    props: {
      hostMachine: sampleSessionContext.machine,
      desktop,
    },
    global: {
      plugins: [createPinia(), i18n],
    },
  })

  await flushPromises()
  await wrapper.get('[data-android-emulator-item="DeskFleet_API35_arm64"]').trigger("click")
  await flushPromises()

  await wrapper.get("[data-android-preview-refresh]").trigger("click")
  await flushPromises()

  const notice = wrapper.get("[data-error-notice]")
  expect(notice.text()).toContain(sdkError)
  expect(notice.text()).not.toContain(i18n.global.t("errors.turn_quota_exhausted.title"))
})
