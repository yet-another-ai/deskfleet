import { configureClient, getClient } from "@deskfleet/client/platform"
import type { WindowsDesktopServiceApi, WindowsDesktopServiceState } from "@deskfleet/client/windows-desktop-service"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import AccountShell from "../../AccountShell.vue"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { fakeCentral } from "../../test/central.ts"
import WindowsDesktopServiceNotice from "./WindowsDesktopServiceNotice.vue"

const host = getClient()
let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia> | undefined
let publish: (state: WindowsDesktopServiceState) => void
let api: WindowsDesktopServiceApi
const get = vi.fn<WindowsDesktopServiceApi["get"]>()
const setEnabled = vi.fn<WindowsDesktopServiceApi["setEnabled"]>()
const update = vi.fn<NonNullable<WindowsDesktopServiceApi["update"]>>()
const unsubscribe = vi.fn()

const needsElevation: WindowsDesktopServiceState = {
  available: true,
  installed: true,
  running: true,
  maintenanceInstalled: false,
  updateAvailable: true,
  silentUpdateAvailable: false,
}

const upToDate: WindowsDesktopServiceState = {
  available: true,
  installed: true,
  running: true,
  maintenanceInstalled: true,
  updateAvailable: false,
  silentUpdateAvailable: false,
}

beforeEach(() => {
  get.mockReset().mockResolvedValue(needsElevation)
  setEnabled.mockReset().mockResolvedValue(upToDate)
  update.mockReset().mockResolvedValue(upToDate)
  unsubscribe.mockReset()
  api = {
    get,
    setEnabled,
    update,
    onChanged: listener => { publish = listener; return unsubscribe },
  }
  configureClient({ ...host, platform: "win32", windowsDesktopService: api })
  i18n.global.locale.value = "en-US"
})

afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  if (pinia) disposePinia(pinia)
  pinia = undefined
  configureClient(host)
  vi.unstubAllGlobals()
  i18n.global.locale.value = "en-US"
  await router.replace("/")
})

async function render() {
  wrapper = mount(WindowsDesktopServiceNotice, { global: { plugins: [i18n] } })
  await flushPromises()
  return wrapper
}

test("prompts when a Windows desktop service update requires administrator approval", async () => {
  const view = await render()
  expect(view.text()).toContain("Desktop service update needs administrator approval")
  expect(view.get("[data-windows-service-update-action]").text()).toBe("Update service")
  expect(update).not.toHaveBeenCalled()
})

test.each<WindowsDesktopServiceState>([
  { available: false, installed: false, running: false },
  { available: true, installed: false, running: false },
  { available: true, installed: true, running: true, maintenanceInstalled: true, updateAvailable: false, silentUpdateAvailable: false },
  { available: true, installed: true, running: true, maintenanceInstalled: true, updateAvailable: true, silentUpdateAvailable: true },
])("stays hidden when no elevated service update is needed: %o", async state => {
  get.mockResolvedValue(state)
  const view = await render()
  expect(view.find("[data-windows-service-update]").exists()).toBe(false)
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect(get).toHaveBeenCalledTimes(1)
})

test("does nothing when the host does not expose the Windows service API", async () => {
  configureClient({ ...host, platform: "darwin", windowsDesktopService: undefined })
  const view = await render()
  expect(view.find("[data-windows-service-update]").exists()).toBe(false)
  expect(get).not.toHaveBeenCalled()
})

test("runs the update once, shows loading state, and hides after completion", async () => {
  let finish!: (value: WindowsDesktopServiceState) => void
  update.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const view = await render()
  const button = view.get<HTMLButtonElement>("[data-windows-service-update-action]")
  await button.trigger("click")
  expect(button.element.disabled).toBe(true)
  expect(button.text()).toBe("Updating service…")
  await button.trigger("click")
  expect(update).toHaveBeenCalledTimes(1)
  finish(upToDate)
  await flushPromises()
  expect(view.find("[data-windows-service-update]").exists()).toBe(false)
})

test("shows an inline retry alert after cancelled approval and translates live", async () => {
  const reportError = vi.fn()
  vi.stubGlobal("reportError", reportError)
  update.mockRejectedValueOnce(new Error("Administrator approval was cancelled"))
  const view = await render()
  await view.get("[data-windows-service-update-action]").trigger("click")
  await flushPromises()
  expect(reportError).not.toHaveBeenCalled()
  expect(view.get('[role="alert"]').attributes("title")).toBe("Administrator approval was cancelled")
  expect(view.get('[role="alert"]').text()).toContain("Settings → Permissions")
  expect(view.get("[data-windows-service-update-action]").text()).toBe("Retry service update")

  i18n.global.locale.value = "zh-cmn-Hans-CN"
  await flushPromises()
  expect(view.text()).toContain("桌面服务更新需要管理员授权")
  expect(view.get("[data-windows-service-update-action]").text()).toBe("重试更新服务")

  await view.get("[data-windows-service-update-action]").trigger("click")
  await flushPromises()
  expect(update).toHaveBeenCalledTimes(2)
  expect(view.find("[data-windows-service-update]").exists()).toBe(false)
})

test("reacts to live service state changes, wins over stale snapshots, and unsubscribes", async () => {
  let resolveGet!: (value: WindowsDesktopServiceState) => void
  get.mockImplementation(() => new Promise(resolve => { resolveGet = resolve }))
  const view = await render()
  publish(needsElevation)
  resolveGet({ ...needsElevation, silentUpdateAvailable: true })
  await flushPromises()
  expect(view.find("[data-windows-service-update]").exists()).toBe(true)

  // Updating from Settings hides the sidebar notice immediately.
  publish(upToDate)
  await flushPromises()
  expect(view.find("[data-windows-service-update]").exists()).toBe(false)

  view.unmount()
  wrapper = undefined
  expect(unsubscribe).toHaveBeenCalledTimes(1)
})

test("stale focus refresh does not overwrite a newer onChanged event", async () => {
  const view = await render()
  expect(view.find("[data-windows-service-update]").exists()).toBe(true)

  let resolveFocusGet!: (value: WindowsDesktopServiceState) => void
  get.mockImplementationOnce(() => new Promise(resolve => { resolveFocusGet = resolve }))
  window.dispatchEvent(new Event("focus"))
  await vi.waitFor(() => expect(resolveFocusGet).toBeTypeOf("function"))

  // Live event marks the service up to date before the slower focus snapshot returns.
  publish(upToDate)
  await flushPromises()
  expect(view.find("[data-windows-service-update]").exists()).toBe(false)

  resolveFocusGet(needsElevation)
  await flushPromises()
  expect(view.find("[data-windows-service-update]").exists()).toBe(false)
})

test("dismiss hides the notice for the current session across remounts", async () => {
  const view = await render()
  await view.get("[data-windows-service-update-dismiss]").trigger("click")
  expect(view.find("[data-windows-service-update]").exists()).toBe(false)
  view.unmount()
  wrapper = undefined

  const remounted = await render()
  expect(remounted.find("[data-windows-service-update]").exists()).toBe(false)
})

test("appears above the account footer when no machine is selected", async () => {
  pinia = createPinia()
  const central = fakeCentral()
  const desktopHost = { ...host, platform: "win32" as const, windowsDesktopService: api, central: central.central }
  configureClient(desktopHost)
  await router.replace("/")
  wrapper = mount(AccountShell, { props: { host: desktopHost }, global: { plugins: [pinia, router, i18n] } })
  await vi.waitFor(() => expect(wrapper!.find("aside [data-windows-service-update]").exists()).toBe(true))
  const notice = wrapper.get("aside [data-windows-service-update]").element
  expect(notice.nextElementSibling?.tagName).toBe("FOOTER")
  expect(update).not.toHaveBeenCalled()
})
