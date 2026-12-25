import { getClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { LocalAgentState } from "@deskfleet/client/local-agent"
import { onboardingPermissions, type OnboardingApi, type OnboardingPermissionsState, type OnboardingState } from "@deskfleet/client/onboarding"
import type { DevicePermissionKind, DevicePermissionsApi, DevicePermissionState } from "@deskfleet/client/permissions"
import { createStaticDevicePermissionsClientPlugin } from "@deskfleet/client/plugins/index"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import PermissionsSettings from "./PermissionsSettings.vue"

let view: VueWrapper | undefined
let uiShell: TestUiShellContext | undefined
afterEach(async () => {
  view?.unmount()
  view = undefined
  await uiShell?.dispose()
  uiShell = undefined
  vi.restoreAllMocks()
})

function setup(platform: DeskfleetDesktopApi["platform"] = "darwin", localAgent = true, backend: OnboardingState["linuxDesktopBackend"] = platform === "linux" ? "wayland" : undefined) {
  const state: OnboardingState = { step: "complete", permissionSteps: onboardingPermissions(platform, backend, localAgent), linuxDesktopBackend: backend }
  const permissions: OnboardingPermissionsState = {
    localNetwork: "not-requested",
    ...(platform === "linux" ? { auv: { status: "not-requested" as const } } : {}),
    linuxDesktopBackend: backend,
    fullDiskAccessPermission: { status: "denied" },
    screenCapturePermission: { status: "denied" },
    accessibilityPermission: { status: "granted" },
  }
  const listeners = new Set<(state: LocalAgentState) => void>()
  const application = { restart: vi.fn(async () => {}) }
  const onboarding = {
    get: vi.fn(async () => ({ ...state })),
    permissions: vi.fn(async () => ({ ...permissions })),
    requestPermission: vi.fn<OnboardingApi["requestPermission"]>(async kind => {
      if (kind === "auv") { permissions.auv = { status: "saved" }; return { auv: permissions.auv } }
      return kind === "localNetwork" ? { localNetwork: "attempted" } : { ...permissions, [`${kind}Permission`]: { status: "requesting" } }
    }),
    openLocalNetworkSettings: vi.fn(async () => {}),
    advanceAccount: vi.fn(async () => state),
    setMachineControlEnabled: vi.fn(async () => state),
    advancePermission: vi.fn(async () => state),
  } satisfies OnboardingApi
  const host: DeskfleetDesktopApi = {
    ...getClient(), platform, onboarding, application,
    settings: { ...getClient().settings, get: vi.fn(async () => ({ enabled: localAgent, status: localAgent ? "running" : "stopped" } as LocalAgentState)), onChanged(listener) { listeners.add(listener); return () => { listeners.delete(listener) } } },
  }
  return {
    host, state, permissions, onboarding, application, listeners,
    mount() {
      view = mount(PermissionsSettings, { global: { plugins: [i18n], provide: { [platformClientKey as symbol]: host } } })
      return view
    },
    changed(change: Partial<LocalAgentState> = {}) {
      for (const listener of listeners) listener({ enabled: localAgent, status: localAgent ? "running" : "stopped", ...permissions, ...change })
    },
    changedSnapshot(state: LocalAgentState) {
      for (const listener of listeners) listener(state)
    },
  }
}

function card(kind: string) { return view!.get(`[data-permission="${kind}"]`) }

test("Windows permissions can enable remote control while locked", async () => {
  const app = setup("win32")
  const get = vi.fn(async () => ({ available: true, installed: false, running: false }))
  const setEnabled = vi.fn(async () => ({ available: true, installed: true, running: true }))
  app.host.windowsDesktopService = { get, setEnabled }
  app.mount()
  await flushPromises()
  expect(view!.text()).toContain("Remote control while locked")
  expect(view!.text()).not.toContain("No additional system permissions")
  expect(view!.get('[role="switch"]').attributes("aria-checked")).toBe("false")
  await view!.get('[role="switch"]').trigger("click")
  await flushPromises()
  expect(setEnabled).toHaveBeenCalledExactlyOnceWith(true)
  expect(view!.get('[role="switch"]').attributes("aria-checked")).toBe("true")
})

test("Windows without a service API shows the empty permissions state", async () => {
  const app = setup("win32")
  app.host.windowsDesktopService = undefined
  app.mount()
  await flushPromises()
  expect(view!.find('[role="switch"]').exists()).toBe(false)
  expect(view!.text()).toContain("No additional system permissions")
})

test.each([true, false])("Windows keeps service setup hidden when machine control is disabled (onboarding API: %s)", async withOnboarding => {
  const app = setup("win32", false)
  if (!withOnboarding) app.host.onboarding = undefined
  const get = vi.fn(async () => ({ available: true, installed: false, running: false }))
  const setEnabled = vi.fn()
  app.host.windowsDesktopService = { get, setEnabled }
  app.mount()
  await flushPromises()
  expect(view!.find('[data-permission="windowsDesktopService"]').exists()).toBe(false)
  expect(view!.text()).toContain("No additional system permissions")
  expect(get).not.toHaveBeenCalled()
  expect(setEnabled).not.toHaveBeenCalled()
  expect(app.onboarding.permissions).not.toHaveBeenCalled()

  app.changedSnapshot({ enabled: true, status: "running" })
  await flushPromises()
  expect(view!.find('[data-permission="windowsDesktopService"]').exists()).toBe(true)
  expect(get).toHaveBeenCalledOnce()
  app.changedSnapshot({ enabled: false, status: "stopped" })
  await flushPromises()
  expect(view!.find('[data-permission="windowsDesktopService"]').exists()).toBe(false)
  expect(setEnabled).not.toHaveBeenCalled()
})

test("disabling machine control keeps a stale settings refresh from reopening Windows service setup", async () => {
  const app = setup("win32")
  const get = vi.fn(async () => ({ available: true, installed: false, running: false }))
  app.host.windowsDesktopService = { get, setEnabled: vi.fn() }
  app.mount()
  await flushPromises()
  let resolve!: (state: OnboardingState) => void
  app.onboarding.get.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  app.changedSnapshot({ enabled: false, status: "stopped" })
  resolve({ ...app.state })
  await flushPromises()
  expect(view!.find('[data-permission="windowsDesktopService"]').exists()).toBe(false)
})

test("refreshing permissions also refreshes Windows service status", async () => {
  const app = setup("win32")
  const get = vi.fn()
    .mockResolvedValueOnce({ available: true, installed: false, running: false })
    .mockResolvedValueOnce({ available: true, installed: true, running: true })
  app.host.windowsDesktopService = { get, setEnabled: vi.fn() }
  app.mount()
  await flushPromises()
  expect(view!.get('[role="switch"]').attributes("aria-checked")).toBe("false")
  await click(i18n.global.t("permissionsSettings.refresh"))
  expect(get).toHaveBeenCalledTimes(2)
  expect(view!.get('[role="switch"]').attributes("aria-checked")).toBe("true")
})

test("Windows service remains available without the onboarding API", async () => {
  const app = setup("win32")
  const get = vi.fn(async () => ({ available: true, installed: false, running: false }))
  app.host.onboarding = undefined
  app.host.windowsDesktopService = { get, setEnabled: vi.fn() }
  app.mount()
  await flushPromises()
  expect(view!.text()).toContain("Remote control while locked")
  expect(view!.text()).not.toContain(i18n.global.t("permissionsSettings.unavailable"))
  expect(view!.get('[role="switch"]').attributes("aria-checked")).toBe("false")
  await click(i18n.global.t("permissionsSettings.refresh"))
  expect(get).toHaveBeenCalledTimes(2)
})

test.each(["darwin", "linux"] as const)("%s does not show the Windows service control", async platform => {
  const app = setup(platform)
  const get = vi.fn(async () => ({ available: true, installed: false, running: false }))
  app.host.windowsDesktopService = { get, setEnabled: vi.fn() }
  app.mount()
  await flushPromises()
  expect(view!.text()).not.toContain("Remote control while locked")
  expect(get).not.toHaveBeenCalled()
})
async function click(text: string) {
  const button = view!.findAll("button").find(button => button.text() === text)
  expect(button, `Button ${text}`).toBeDefined()
  await button!.trigger("click")
  await flushPromises()
}

test("reviews all macOS permissions after welcome and requests them without advancing setup", async () => {
  const app = setup()
  app.mount()
  await flushPromises()
  expect(view!.findAll("h2").map(title => title.text())).toEqual(["Local network", "Full Disk Access", "Screen recording", "Mouse and keyboard control"])
  expect(card("accessibility").text()).toContain("macOS calls this Accessibility")
  expect(card("accessibility").text()).toContain("fully quit and reopen DeskFleet")
  await click("Restart DeskFleet")
  expect(app.application.restart).toHaveBeenCalledOnce()
  expect(card("accessibility").get('[role="status"]').text()).toBe("Access enabled")
  expect(app.onboarding.requestPermission).not.toHaveBeenCalled()
  await card("screenCapture").get("button").trigger("click")
  await flushPromises()
  expect(app.onboarding.requestPermission).toHaveBeenCalledExactlyOnceWith("screenCapture")
  expect(card("screenCapture").get('[role="status"]').text()).toBe("Waiting for macOS authorization…")
  expect(app.onboarding.advancePermission).not.toHaveBeenCalled()
  expect(app.onboarding.advanceAccount).not.toHaveBeenCalled()
  expect(app.onboarding.setMachineControlEnabled).not.toHaveBeenCalled()
})

test("local network requests stay explicit and an attempted request is never shown as a grant", async () => {
  const app = setup()
  app.mount()
  await flushPromises()
  await click("Request access")
  expect(app.onboarding.requestPermission).toHaveBeenCalledExactlyOnceWith("localNetwork")
  expect(card("localNetwork").get('[role="status"]').text()).toBe("Request sent. Check System Settings to confirm access is enabled.")
  await click("Open System Settings")
  expect(app.onboarding.openLocalNetworkSettings).toHaveBeenCalledOnce()
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect(app.onboarding.requestPermission).toHaveBeenCalledOnce()
})

test("rechecks permissions on focus and by request, and permits retry after a failed refresh", async () => {
  const app = setup()
  app.mount()
  await flushPromises()
  app.permissions.fullDiskAccessPermission = { status: "granted" }
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect(card("fullDiskAccess").get('[role="status"]').text()).toBe("Access enabled")
  expect(app.onboarding.permissions).toHaveBeenCalledTimes(2)
  app.onboarding.permissions.mockRejectedValueOnce(new Error("Daemon unavailable"))
  await click(i18n.global.t("permissionsSettings.refresh"))
  expect(view!.get('[role="alert"]').text()).toBe("Daemon unavailable")
  await click(i18n.global.t("permissionsSettings.refresh"))
  expect(view!.find('[role="alert"]').exists()).toBe(false)
  expect(app.onboarding.requestPermission).not.toHaveBeenCalled()
})

test("keeps newer permission events when an older refresh response arrives", async () => {
  const app = setup()
  let resolve!: (permissions: OnboardingPermissionsState) => void
  app.onboarding.permissions.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  app.mount()
  await flushPromises()
  const stale = { ...app.permissions }
  app.permissions.fullDiskAccessPermission = { status: "granted" }
  app.changed()
  resolve(stale)
  await flushPromises()
  expect(card("fullDiskAccess").get('[role="status"]').text()).toBe("Access enabled")
  view!.unmount()
  view = undefined
  expect(app.listeners.size).toBe(0)
})

test.each(["starting", "stopped", "error"] as const)("a %s lifecycle snapshot preserves known permission decisions", async status => {
  const app = setup()
  app.mount()
  await flushPromises()
  // LocalAgentController clears these fields during startup, shutdown, and errors.
  app.changedSnapshot({
    enabled: true, status, linuxDesktopBackend: undefined,
    fullDiskAccessPermission: undefined, screenCapturePermission: undefined, accessibilityPermission: undefined,
  })
  await flushPromises()
  expect(card("fullDiskAccess").get('[role="status"]').text()).toBe("Access is not enabled yet")
  expect(card("accessibility").get('[role="status"]').text()).toBe("Access enabled")
})

test("a lifecycle-only event does not invalidate a pending permission refresh", async () => {
  const app = setup()
  app.mount()
  await flushPromises()
  let resolve!: (permissions: OnboardingPermissionsState) => void
  app.onboarding.permissions.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect(app.onboarding.permissions).toHaveBeenCalledTimes(2)
  app.changedSnapshot({ enabled: true, status: "starting" })
  resolve({ ...app.permissions, fullDiskAccessPermission: { status: "granted" } })
  await flushPromises()
  expect(card("fullDiskAccess").get('[role="status"]').text()).toBe("Access enabled")
  expect(card("screenCapture").get('[role="status"]').text()).toBe("Access is not enabled yet")
})

test("disabling the local agent during a pending configuration read hides daemon cards despite its stale result", async () => {
  const app = setup()
  app.mount()
  await flushPromises()
  let resolve!: (state: OnboardingState) => void
  app.onboarding.get.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect(app.onboarding.get).toHaveBeenCalledTimes(2)
  app.changedSnapshot({ enabled: false, status: "stopped" })
  await flushPromises()
  expect(view!.findAll("h2").map(title => title.text())).toEqual(["Local network"])
  resolve({ ...app.state })
  await flushPromises()
  expect(view!.findAll("h2").map(title => title.text())).toEqual(["Local network"])
  expect(app.onboarding.requestPermission).not.toHaveBeenCalled()
})

test("a partial permission event updates its supplied decision and preserves the others", async () => {
  const app = setup()
  app.mount()
  await flushPromises()
  app.changedSnapshot({ enabled: true, status: "running", screenCapturePermission: { status: "granted" } })
  await flushPromises()
  expect(card("screenCapture").get('[role="status"]').text()).toBe("Access enabled")
  expect(card("fullDiskAccess").get('[role="status"]').text()).toBe("Access is not enabled yet")
  expect(card("accessibility").get('[role="status"]').text()).toBe("Access enabled")
})

test("keeps newer daemon events during a permission request and retains the host network result", async () => {
  const app = setup()
  app.mount()
  await flushPromises()
  let resolve!: (permissions: OnboardingPermissionsState) => void
  app.onboarding.requestPermission.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  await card("screenCapture").get("button").trigger("click")
  app.permissions.screenCapturePermission = { status: "granted" }
  app.changed()
  resolve({ screenCapturePermission: { status: "requesting" } })
  await flushPromises()
  expect(card("screenCapture").get('[role="status"]').text()).toBe("Access enabled")
  app.onboarding.requestPermission.mockImplementationOnce(async () => {
    app.changed()
    return { localNetwork: "attempted" }
  })
  await click("Request access")
  expect(card("localNetwork").get('[role="status"]').text()).toContain("Request sent.")
})

test("Wayland uses shared consent and blocks duplicate requests while the desktop dialog is open", async () => {
  const app = setup("linux")
  app.permissions.accessibilityPermission = { status: "denied" }
  app.mount()
  await flushPromises()
  expect(view!.findAll("h2").map(title => title.text())).toEqual(["Screen sharing", "Mouse and keyboard control", "AI computer access"])
  app.onboarding.requestPermission.mockResolvedValueOnce({
    screenCapturePermission: { status: "requesting" }, accessibilityPermission: { status: "requesting" },
  })
  await card("screenCapture").get("button").trigger("click")
  await flushPromises()
  expect(app.onboarding.requestPermission).toHaveBeenCalledExactlyOnceWith("screenCapture")
  for (const kind of ["screenCapture", "accessibility"]) {
    expect(card(kind).get("button").attributes("disabled")).toBeDefined()
    expect(card(kind).get('[role="status"]').text()).toBe("Waiting for desktop authorization…")
  }
  app.permissions.screenCapturePermission = { status: "denied" }
  app.permissions.accessibilityPermission = { status: "denied" }
  app.changed()
  await flushPromises()
  expect(card("accessibility").get("button").attributes("disabled")).toBeUndefined()
  await card("accessibility").get("button").trigger("click")
  await flushPromises()
  expect(app.onboarding.requestPermission).toHaveBeenLastCalledWith("accessibility")
})

test("Wayland can reselect granted screens while permission checks remain silent", async () => {
  const app = setup("linux")
  app.permissions.screenCapturePermission = { status: "granted" }
  app.mount()
  await flushPromises()
  expect(card("screenCapture").text()).toContain("If a screen picker appears, select every monitor you want to access remotely")
  expect(card("screenCapture").text()).toContain("Only authorized screens appear remotely")
  expect(card("screenCapture").text()).toContain("stops current remote viewing and control")
  expect(card("screenCapture").get("button").text()).toBe("Authorize again")
  expect(card("accessibility").find("button").exists()).toBe(false)
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  await click(i18n.global.t("permissionsSettings.refresh"))
  expect(app.onboarding.requestPermission).not.toHaveBeenCalled()

  let resolve!: (permissions: OnboardingPermissionsState) => void
  app.onboarding.requestPermission.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  await card("screenCapture").get("button").trigger("click")
  expect(card("screenCapture").get("button").attributes("disabled")).toBeDefined()
  await card("screenCapture").get("button").trigger("click")
  expect(app.onboarding.requestPermission).toHaveBeenCalledExactlyOnceWith("screenCapture")
  resolve({ screenCapturePermission: { status: "requesting" }, accessibilityPermission: { status: "requesting" } })
  await flushPromises()
  expect(card("screenCapture").get("button").attributes("disabled")).toBeDefined()
  app.changed()
  await flushPromises()
  expect(card("screenCapture").get("button").text()).toBe("Authorize again")
  expect(card("screenCapture").get("button").attributes("disabled")).toBeUndefined()
  expect(app.onboarding.advancePermission).not.toHaveBeenCalled()
})

test("Linux follows late backend events and does not restore Wayland cards from a stale refresh", async () => {
  const app = setup("linux")
  let resolve!: (permissions: OnboardingPermissionsState) => void
  app.onboarding.permissions.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  app.mount()
  await flushPromises()
  app.changedSnapshot({ enabled: true, status: "running", linuxDesktopBackend: "x11" })
  resolve({ ...app.permissions })
  await flushPromises()
  expect(view!.findAll("h2").map(title => title.text())).toEqual(["AI computer access"])
  app.changedSnapshot({ enabled: true, status: "running", linuxDesktopBackend: "wayland" })
  await flushPromises()
  expect(view!.findAll("h2")).toHaveLength(3)
})

test("macOS without a local agent only exposes the host network permission", async () => {
  const app = setup("darwin", false)
  app.mount()
  await flushPromises()
  expect(view!.findAll("h2").map(title => title.text())).toEqual(["Local network"])
})

test.each(["win32", "linux"] as const)("%s with its local agent disabled needs no permission requests", async platform => {
  const app = setup(platform, false, platform === "linux" ? "x11" : undefined)
  app.mount()
  await flushPromises()
  expect(view!.findAll("h2")).toHaveLength(0)
  expect(app.onboarding.permissions).not.toHaveBeenCalled()
  expect(app.onboarding.requestPermission).not.toHaveBeenCalled()
})

test.each(["wayland", "x11", undefined] as const)("Linux %s offers independent AUV authorization and silently checks on focus", async backend => {
  const app = setup("linux", true, backend)
  if (backend === undefined) { app.state.linuxDesktopBackend = undefined; app.permissions.linuxDesktopBackend = undefined; app.state.permissionSteps = ["auv"] }
  app.permissions.screenCapturePermission = { status: "requesting" }
  app.permissions.accessibilityPermission = { status: "requesting" }
  app.mount()
  await flushPromises()
  expect(card("auv").get('[role="status"]').text()).toBe("AUV has not been authorized")
  expect(card("auv").text()).toContain("screenshots")
  expect(card("auv").findAll("button")[0]!.attributes("disabled")).toBeUndefined()
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  await click("Check again")
  expect(app.onboarding.requestPermission).not.toHaveBeenCalled()
  await click("Authorize AUV")
  expect(app.onboarding.requestPermission).toHaveBeenCalledExactlyOnceWith("auv")
  expect(card("auv").get('[role="status"]').text()).toBe("AUV authorization saved")
  expect(card("auv").text()).toContain("expires or is revoked")
  expect(app.onboarding.advancePermission).not.toHaveBeenCalled()
  await click("Authorize AUV again")
  expect(app.onboarding.requestPermission).toHaveBeenCalledTimes(2)
})

test("AUV authorization prevents duplicate requests and retains its result across native permission events", async () => {
  const app = setup("linux")
  let finish!: (state: OnboardingPermissionsState) => void
  app.onboarding.requestPermission.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  app.mount()
  await flushPromises()
  await click("Authorize AUV")
  expect(card("auv").get('[role="status"]').text()).toBe("Waiting for AUV authorization…")
  await click("Authorize AUV")
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect(app.onboarding.requestPermission).toHaveBeenCalledOnce()
  expect(app.onboarding.permissions).toHaveBeenCalledOnce()
  app.changedSnapshot({ enabled: true, status: "running", screenCapturePermission: { status: "granted" } })
  finish({ auv: { status: "saved" }, screenCapturePermission: { status: "denied" } })
  await flushPromises()
  expect(card("auv").get('[role="status"]').text()).toBe("AUV authorization saved")
  expect(card("screenCapture").get('[role="status"]').text()).toBe("Access enabled")
})

test("a cancelled AUV request stays available for retry", async () => {
  const app = setup("linux")
  app.onboarding.requestPermission.mockResolvedValueOnce({ auv: { status: "error", error: "Authorization cancelled" } })
  app.mount()
  await flushPromises()
  await click("Authorize AUV")
  expect(card("auv").get('[role="alert"]').text()).toBe("Authorization cancelled")
  expect(card("auv").get('[role="status"]').text()).toBe("AUV authorization was not saved")
  await click("Authorize AUV")
  expect(card("auv").find('[role="alert"]').exists()).toBe(false)
  expect(card("auv").get('[role="status"]').text()).toBe("AUV authorization saved")
})

test("a silent AUV status read survives a concurrent native permission update", async () => {
  const app = setup("linux")
  let finish!: (state: OnboardingPermissionsState) => void
  app.onboarding.permissions.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  app.mount()
  await flushPromises()
  app.changedSnapshot({ enabled: true, status: "running", accessibilityPermission: { status: "denied" } })
  finish({ ...app.permissions, auv: { status: "saved" } })
  await flushPromises()
  expect(card("auv").get('[role="status"]').text()).toBe("AUV authorization saved")
  expect(card("accessibility").get('[role="status"]').text()).toBe("Access is not enabled yet")
  expect(app.onboarding.requestPermission).not.toHaveBeenCalled()
})

test("does not expose permission actions without the desktop onboarding API", async () => {
  const app = setup("web")
  app.host.onboarding = undefined
  app.mount()
  await flushPromises()
  expect(view!.findAll("button")).toHaveLength(0)
  expect(app.listeners.size).toBe(0)
})

test("macOS desktop includes notification permission and opens system settings when denied", async () => {
  const app = setup("darwin")
  const getNotificationPermission = vi.fn<() => Promise<"default" | "granted" | "denied">>(async () => "default")
  const requestNotificationPermission = vi.fn<() => Promise<"default" | "granted" | "denied">>(async () => "denied")
  app.host.settings.getNotificationPermission = getNotificationPermission
  app.host.settings.requestNotificationPermission = requestNotificationPermission
  app.mount()
  await flushPromises()
  expect(view!.findAll("h2").map(title => title.text())).toEqual([
    "Local network",
    "Full Disk Access",
    "Screen recording",
    "Mouse and keyboard control",
    "Notifications",
  ])
  expect(getNotificationPermission).toHaveBeenCalledOnce()
  await card("notifications").get("button").trigger("click")
  await flushPromises()
  expect(requestNotificationPermission).toHaveBeenCalledOnce()
  expect(card("notifications").get('[role="status"]').text()).toContain("blocked")
  await card("notifications").get("button").trigger("click")
  await flushPromises()
  expect(requestNotificationPermission).toHaveBeenCalledTimes(2)
})

test("mobile client renders device permissions from devicePermissionsApiKey and opens OS settings when denied", async () => {
  const states: Record<DevicePermissionKind, DevicePermissionState> = {
    notifications: { status: "default" },
    microphone: { status: "denied", canOpenSettings: true },
    speechRecognition: { status: "granted" },
    localNetwork: { status: "default", canOpenSettings: true },
    screenCapture: { status: "unsupported" },
  }
  const deviceApi: DevicePermissionsApi = {
    supported: () => ["notifications", "microphone", "speechRecognition", "localNetwork"],
    check: vi.fn(async (kind: DevicePermissionKind) => ({ ...states[kind] })),
    request: vi.fn(async (kind: DevicePermissionKind) => {
      if (kind === "localNetwork") {
        states.localNetwork = { status: "attempted", canOpenSettings: true }
        return { ...states.localNetwork }
      }
      states[kind] = { status: "granted" }
      return { ...states[kind] }
    }),
    openSettings: vi.fn(async () => {}),
  }
  const host: DeskfleetDesktopApi = {
    ...getClient(),
    platform: "web",
    mobile: true,
    onboarding: undefined,
  }
  uiShell = await createTestUiShell({
    api: host,
    clientPlugins: [createStaticDevicePermissionsClientPlugin(deviceApi)],
  })
  view = mount(PermissionsSettings, {
    global: {
      plugins: [i18n],
      provide: {
        ...uiShell.provide,
        [platformClientKey as symbol]: host,
      },
    },
  })
  await flushPromises()
  expect(view.text()).toContain("Review the access DeskFleet needs on this device.")
  expect(view.text()).not.toContain(i18n.global.t("permissionsSettings.unavailable"))
  expect(view.findAll("h2").map(title => title.text())).toEqual([
    "Notifications",
    "Microphone",
    "Speech recognition",
    "Local network",
  ])
  expect(card("speechRecognition").get('[role="status"]').text()).toBe("Access enabled")
  expect(card("speechRecognition").find("button").exists()).toBe(false)

  await card("notifications").get("button").trigger("click")
  await flushPromises()
  expect(deviceApi.request).toHaveBeenCalledWith("notifications")
  expect(card("notifications").get('[role="status"]').text()).toBe("Notifications are allowed on this device.")

  await card("microphone").get("button").trigger("click")
  await flushPromises()
  expect(deviceApi.openSettings).toHaveBeenCalledWith("microphone")

  await card("localNetwork").findAll("button")[0]!.trigger("click")
  await flushPromises()
  expect(deviceApi.request).toHaveBeenCalledWith("localNetwork")
  expect(card("localNetwork").get('[role="status"]').text()).toContain("Request sent.")
})

test("desktop deduplicates device permissions already covered by onboarding steps", async () => {
  const app = setup("darwin", true)
  const deviceApi: DevicePermissionsApi = {
    supported: () => ["microphone", "screenCapture"],
    check: vi.fn(async () => ({ status: "default" as const })),
    request: vi.fn(async () => ({ status: "granted" as const })),
  }
  uiShell = await createTestUiShell({
    api: app.host,
    clientPlugins: [createStaticDevicePermissionsClientPlugin(deviceApi)],
  })
  view = mount(PermissionsSettings, {
    global: {
      plugins: [i18n],
      provide: {
        ...uiShell.provide,
        [platformClientKey as symbol]: app.host,
      },
    },
  })
  await flushPromises()
  expect(view.findAll('[data-permission="screenCapture"]')).toHaveLength(1)
  expect(view.findAll("h2").map(title => title.text())).toEqual([
    "Local network",
    "Full Disk Access",
    "Screen recording",
    "Mouse and keyboard control",
    "Microphone",
  ])
  expect(deviceApi.check).toHaveBeenCalledExactlyOnceWith("microphone")

  // Turning off machine control drops onboarding's screenCapture card and reveals the device-level one.
  app.changedSnapshot({ enabled: false, status: "stopped" })
  await flushPromises()
  expect(view.findAll("h2").map(title => title.text())).toEqual([
    "Local network",
    "Microphone",
    "Screen & system audio recording",
  ])
  expect(deviceApi.check).toHaveBeenCalledWith("screenCapture")
  expect(card("microphone").get("button").text()).toBe("Request access")
  expect(card("screenCapture").get("button").text()).toBe("Enable access")
  expect(card("screenCapture").text()).toContain("Privacy & Security → Screen & System Audio Recording")
  expect(card("screenCapture").text()).toContain("fully quit and reopen DeskFleet")
})

test("Windows desktop shows microphone privacy permission and opens Windows settings when denied", async () => {
  const app = setup("win32", false)
  const openSettings = vi.fn(async () => {})
  const deviceApi: DevicePermissionsApi = {
    supported: () => ["microphone"],
    check: vi.fn(async () => ({ status: "denied" as const, canOpenSettings: true })),
    request: vi.fn(async () => ({ status: "denied" as const, canOpenSettings: true })),
    openSettings,
  }
  uiShell = await createTestUiShell({
    api: app.host,
    clientPlugins: [createStaticDevicePermissionsClientPlugin(deviceApi)],
  })
  view = mount(PermissionsSettings, {
    global: {
      plugins: [i18n],
      provide: {
        ...uiShell.provide,
        [platformClientKey as symbol]: app.host,
      },
    },
  })
  await flushPromises()
  expect(view.findAll("h2").map(title => title.text())).toEqual(["Microphone"])
  expect(card("microphone").get('[role="status"]').text()).toContain("blocked")
  expect(card("microphone").get("button").text()).toBe("Open System Settings")
  await card("microphone").get("button").trigger("click")
  await flushPromises()
  expect(openSettings).toHaveBeenCalledExactlyOnceWith("microphone")
})
