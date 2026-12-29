import { configureClient, getClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import AccountShell from "../../AccountShell.vue"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { fakeCentral } from "../../test/central.ts"

const host = getClient()
let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia> | undefined

beforeEach(() => {
  pinia = createPinia()
  i18n.global.locale.value = "en-US"
})

afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  if (pinia) disposePinia(pinia)
  pinia = undefined
  localStorage.removeItem("deskfleet.notifications-onboarding-complete")
  configureClient(host)
  i18n.global.locale.value = "en-US"
  await router.replace("/")
  vi.unstubAllGlobals()
})

test("keeps disconnect notices in the shell strip on Settings without a sidebar", async () => {
  const fake = fakeCentral()
  const desktopHost = { ...host, platform: "web" as const, central: fake.central }
  configureClient(desktopHost)
  await router.replace("/settings")
  wrapper = mount(AccountShell, { props: { host: desktopHost }, global: { plugins: [pinia!, router, i18n] } })
  await vi.waitFor(() => expect(wrapper!.find("[data-shell-status-strip]").exists()).toBe(true))
  expect(wrapper!.find("aside").exists()).toBe(false)

  fake.emit({ type: "connection", connected: false })
  await flushPromises()
  expect(wrapper!.find("[data-shell-status-strip]").text()).toContain(i18n.global.t("account.signalingOffline"))
  expect(wrapper!.find("aside [role='status']").exists()).toBe(false)
})

test("keeps revocation notices in the shell strip on the no-machine home", async () => {
  const fake = fakeCentral({
    enrollment: {
      configured: true,
      connected: false,
      revoked: true,
      serverUrl: "https://fleet.example",
      teamId: "team-1",
      machineId: "old",
      identity: { originId: "old-origin", machineId: "1" },
      machineName: "This computer",
    },
  })
  const desktopHost = { ...host, platform: "web" as const, central: fake.central }
  configureClient(desktopHost)
  await router.replace("/")
  wrapper = mount(AccountShell, { props: { host: desktopHost }, global: { plugins: [pinia!, router, i18n] } })
  await vi.waitFor(() => expect(wrapper!.text()).toContain(i18n.global.t("account.enrollmentRevoked")))
  expect(wrapper!.find("[data-shell-status-strip]").text()).toContain(i18n.global.t("account.enrollmentRevoked"))
  expect(wrapper!.find("aside").text()).not.toContain(i18n.global.t("account.enrollmentRevoked"))
})

test("hides the shell strip while browser notification onboarding replaces the signed-in shell", async () => {
  localStorage.removeItem("deskfleet.notifications-onboarding-complete")
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true })
  vi.stubGlobal("Notification", { permission: "default" })
  const fake = fakeCentral({
    enrollment: {
      configured: true,
      connected: false,
      revoked: true,
      serverUrl: "https://fleet.example",
      teamId: "team-1",
      machineId: "old",
      identity: { originId: "old-origin", machineId: "1" },
      machineName: "This computer",
    },
  })
  const desktopHost = {
    ...host,
    platform: "web" as const,
    mobile: false,
    central: fake.central,
    settings: { ...host.settings, getNotificationPermission: undefined },
  }
  configureClient(desktopHost)
  await router.replace("/")
  wrapper = mount(AccountShell, { props: { host: desktopHost }, global: { plugins: [pinia!, router, i18n] } })
  await flushPromises()
  await vi.waitFor(() => expect(wrapper!.text().length).toBeGreaterThan(0))
  expect(wrapper!.find("[data-shell-status-strip]").exists()).toBe(false)
})
