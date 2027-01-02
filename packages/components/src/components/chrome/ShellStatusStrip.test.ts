import { configureClient, getClient } from "@deskfleet/client/platform"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest"
import AccountShell from "../../AccountShell.vue"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { fakeCentral, machineFixture } from "../../test/central.ts"

const host = getClient()
const { happyDOM: viewport } = window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }
const initialWidth = window.innerWidth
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
  viewport.setViewport({ width: initialWidth })
})

test("does not show desktop sidebar notices in the full-window Settings view", async () => {
  const fake = fakeCentral()
  const desktopHost = { ...host, platform: "win32" as const, central: fake.central }
  configureClient(desktopHost)
  await router.replace("/settings")
  wrapper = mount(AccountShell, { props: { host: desktopHost }, global: { plugins: [pinia!, router, i18n] } })
  await vi.waitFor(() => expect(wrapper!.find("nav").exists()).toBe(true))
  fake.emit({ type: "connection", connected: false })
  await flushPromises()
  expect(wrapper.find("aside").exists()).toBe(false)
  expect(wrapper.find("[data-shell-status-strip]").exists()).toBe(false)
  expect(wrapper.text()).not.toContain(i18n.global.t("account.signalingOffline"))
})

test.each([
  { client: "native mobile", mobile: true, width: 1024 },
  { client: "narrow browser", mobile: false, width: 390 },
])("keeps disconnect notices above Settings on a $client", async ({ mobile, width }) => {
  viewport.setViewport({ width })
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
  expect(wrapper.get("nav").element.compareDocumentPosition(strip.element) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
  expect(wrapper.findAll("[data-shell-status-strip]")).toHaveLength(1)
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

async function mountDesktopMachine(path = "/") {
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
  await router.replace(path)
  wrapper = mount(AccountShell, { props: { host: desktopHost }, global: { plugins: [pinia!, router, i18n] }, attachTo: document.body })
  return fake
}

test("keeps a live notice in the machine sidebar when collapsed and restores its visibility on reopen", async () => {
  const fake = await mountDesktopMachine()
  await vi.waitFor(() => expect(wrapper!.find("aside [data-shell-status-strip]").exists()).toBe(true))
  fake.emit({ type: "connection", connected: false })
  await flushPromises()
  const view = wrapper!
  const notice = view.get("aside [data-shell-status-strip] [role=status]").element
  expect(notice.textContent).toContain(i18n.global.t("account.signalingOffline"))

  await view.get('button[aria-label="Hide sidebar"]').trigger("click")
  expect(view.get('aside[aria-hidden="true"] [data-shell-status-strip] [role=status]').element).toBe(notice)
  expect(view.findAll("[data-shell-status-strip]")).toHaveLength(1)
  await view.get('button[aria-label="Show sidebar"]').trigger("click")
  expect(view.get("aside:not([aria-hidden]) [data-shell-status-strip] [role=status]").element).toBe(notice)
  expect(view.findAll("[data-shell-status-strip]")).toHaveLength(1)
})

test("only shows compact desktop notices inside its open sidebar sheet", async () => {
  viewport.setViewport({ width: 600 })
  const fake = await mountDesktopMachine()
  const page = new DOMWrapper(document.body)
  await vi.waitFor(() => expect(page.find('[data-sidebar-icon="bottom"]').exists()).toBe(true))
  fake.emit({ type: "connection", connected: false })
  await flushPromises()
  expect(page.findAll("[data-shell-status-strip]").filter(strip => strip.isVisible())).toHaveLength(0)
  await page.get('button[aria-label="Show sidebar"]').trigger("click")
  await vi.waitFor(() => expect(page.get("[role=dialog] aside [data-shell-status-strip]").text()).toContain(i18n.global.t("account.signalingOffline")))
  expect(page.findAll("[data-shell-status-strip]").filter(strip => strip.isVisible())).toHaveLength(1)
})

test("omits sidebar notices in a chromeless desktop control window", async () => {
  const fake = await mountDesktopMachine("/machines/m1/control?window=chromeless&machine=m1&team=team-1")
  await vi.waitFor(() => expect(wrapper!.find("[data-machine-control-header]").exists()).toBe(true))
  fake.emit({ type: "connection", connected: false })
  await flushPromises()
  expect(wrapper!.find("aside [data-sidebar-scroll-area]").exists()).toBe(false)
  expect(wrapper!.find("[data-shell-status-strip]").exists()).toBe(false)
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
