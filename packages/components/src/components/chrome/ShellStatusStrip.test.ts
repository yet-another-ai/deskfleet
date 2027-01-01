import { configureClient, getClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest"
import AccountShell from "../../AccountShell.vue"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { fakeCentral, machineFixture } from "../../test/central.ts"

const host = getClient()
let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia> | undefined

// The machine window and its toolbar load lazily. Compile them before timing UI transitions.
beforeAll(async () => {
  await Promise.all([import("../account/MachineSurface.vue"), import("../../views/SessionView.vue")])
})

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

test.each([
  { mobile: false, placement: "after", order: Node.DOCUMENT_POSITION_FOLLOWING },
  { mobile: true, placement: "before", order: Node.DOCUMENT_POSITION_PRECEDING },
])("places disconnect notices $placement Settings when mobile is $mobile", async ({ mobile, order }) => {
  const fake = fakeCentral()
  const settingsHost = { ...host, platform: "web" as const, mobile, central: fake.central }
  configureClient(settingsHost)
  await router.replace("/settings")
  wrapper = mount(AccountShell, { props: { host: settingsHost }, global: { plugins: [pinia!, router, i18n] } })
  await vi.waitFor(() => expect(wrapper!.find("[data-shell-status-strip]").exists()).toBe(true))
  expect(wrapper!.find("aside").exists()).toBe(false)

  fake.emit({ type: "connection", connected: false })
  await flushPromises()
  const strip = wrapper.get("[data-shell-status-strip]")
  expect(strip.text()).toContain(i18n.global.t("account.signalingOffline"))
  expect(wrapper.get("nav").element.compareDocumentPosition(strip.element) & order).toBeTruthy()
})

test("places revocation notices before the account footer on the no-machine home", async () => {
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
  const strip = wrapper.get("aside [data-shell-status-strip]")
  expect(strip.text()).toContain(i18n.global.t("account.enrollmentRevoked"))
  expect(strip.element.compareDocumentPosition(wrapper.get("aside footer").element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

test("moves the same notice out of a collapsed machine sidebar and back on reopen", async () => {
  const fake = fakeCentral({ machines: [machineFixture("m1", "team-1", "Studio", false)] })
  Object.assign(fake.central, {
    catalog: async () => ({
      machineId: "m1", lastObservedAt: "2026-10-25T00:00:00Z",
      snapshot: { teamId: "team-1", machineId: "m1", machineName: "Studio", workspaces: [], sessions: [] },
    }),
    sessions: async () => [],
  })
  const desktopHost = { ...host, platform: "win32" as const, central: fake.central }
  configureClient(desktopHost)
  await router.replace("/")
  wrapper = mount(AccountShell, { props: { host: desktopHost }, global: { plugins: [pinia!, router, i18n] }, attachTo: document.body })
  await vi.waitFor(() => expect(wrapper!.find("aside [data-shell-status-strip]").exists()).toBe(true))
  fake.emit({ type: "connection", connected: false })
  await flushPromises()
  const notice = wrapper.get("aside [data-shell-status-strip] [role=status]").element
  expect(notice.textContent).toContain(i18n.global.t("account.signalingOffline"))

  await wrapper.get('button[aria-label="Hide sidebar"]').trigger("click")
  await vi.waitFor(() => {
    expect(wrapper!.find("aside [data-shell-status-strip]").exists()).toBe(false)
    expect(wrapper!.get("[data-shell-status-strip] [role=status]").element).toBe(notice)
    expect(wrapper!.findAll("[data-shell-status-strip]")).toHaveLength(1)
  })
  await wrapper.get('button[aria-label="Show sidebar"]').trigger("click")
  await vi.waitFor(() => expect(wrapper!.get("aside [data-shell-status-strip] [role=status]").element).toBe(notice))
  expect(wrapper.findAll("[data-shell-status-strip]")).toHaveLength(1)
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
