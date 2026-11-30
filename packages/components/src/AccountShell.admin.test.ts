import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, type Pinia } from "pinia"
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest"
import { configureClient, getClient } from "@deskfleet/client/platform"
import { HttpError } from "@deskfleet/client/http-central"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import AccountShell from "./AccountShell.vue"
import { i18n } from "./i18n/index.ts"
import { router } from "./router/index.ts"
import { fakeCentral, machineFixture } from "./test/central.ts"

let view: VueWrapper | undefined
let pinia: Pinia
const host = getClient()
const page = () => new DOMWrapper(document.body)
const button = (text: string) => page().findAll("button").find(value => value.text() === text)!
beforeEach(() => { pinia = createPinia(); configureClient({ ...host, platform: "web" }) })
// These routes load on demand. vi.waitFor only polls for 1s, which misses the form while Vite is still compiling them.
beforeAll(async () => {
  await Promise.all([
    import("./views/SiteAdminView.vue"),
    import("./components/settings/SiteSettings.vue"),
    import("./components/settings/SiteUsageTrends.vue"),
    import("./components/settings/SiteIdentitySettings.vue"),
    import("./components/settings/TurnSettings.vue"),
    import("./components/settings/PlanQuotas.vue"),
    import("./components/settings/CloudflareTurnSettings.vue"),
    import("./components/settings/EnterpriseTeams.vue"),
    import("./components/settings/SiteDeletionRequests.vue"),
    import("./views/NewSessionView.vue"),
    import("./components/account/MachineSurface.vue"),
  ])
})
/** Check the shell as soon as its microtasks render, instead of on a real-time interval. */
async function settled(probe: () => void): Promise<void> {
  let failure: unknown
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      probe()
      return
    } catch (reason) {
      failure = reason
    }
    await flushPromises()
  }
  throw failure
}
afterEach(async () => { view?.unmount(); view = undefined; disposePinia(pinia); configureClient(host); await router.replace("/"); vi.restoreAllMocks() })
function mountShell(fake: ReturnType<typeof fakeCentral>, platform: DeskfleetDesktopApi["platform"] = "web"): void {
  const adapter = { ...host, platform, central: fake.central, siteAdministration: platform === "web" ? fake.central : undefined }
  configureClient(adapter)
  view = mount(AccountShell, {
    props: { host: adapter },
    global: { plugins: [pinia, i18n, router] }, attachTo: document.body,
  })
}

test("a site administrator without any Team opens administration from the account menu and saves settings", async () => {
  const fake = fakeCentral({ siteAdmin: true, teams: [] })
  mountShell(fake)
  await flushPromises()
  await page().get('button[aria-label="Ada"]').trigger("click")
  await button("Site administration").trigger("click")
  await settled(() => expect(page().find('[name="site-name"]').exists()).toBe(true))
  expect(router.currentRoute.value.path).toBe("/admin/settings")
  expect(page().get("h1").text()).toBe("Site settings")
  expect(fake.central.siteSettings).toHaveBeenCalledOnce()
  expect(fake.central.turnSettings).not.toHaveBeenCalled()
  await page().get('[name="site-name"]').setValue("  Studio fleet  ")
  await page().get('[name="announcement"]').setValue("Maintenance on Sunday")
  await page().get('[name="terms-of-service-url"]').setValue("  https://example.test/terms  ")
  await page().get('[name="privacy-terms-url"]').setValue("https://example.test/privacy")
  await page().get('[role="switch"]').trigger("click")
  fake.central.updateSiteSettings.mockRejectedValueOnce(new Error("Unable to save settings"))
  await page().get("form").trigger("submit")
  await flushPromises()
  expect(page().get('[role="alert"]').text()).toBe("Unable to save settings")
  expect(document.title).toBe("DeskFleet")
  await page().get("form").trigger("submit")
  await flushPromises()
  expect(fake.central.updateSiteSettings).toHaveBeenLastCalledWith({ siteName: "Studio fleet", announcement: "Maintenance on Sunday", allowTeamCreation: false, telemetryEnabled: false, termsOfServiceUrl: "https://example.test/terms", privacyTermsUrl: "https://example.test/privacy" })
  expect(view!.text()).toContain("Site settings saved.")
  expect(document.title).toBe("Studio fleet")
  expect(view!.text()).toContain("Maintenance on Sunday")
  await button("Back to app").trigger("click")
  await settled(() => expect(router.currentRoute.value.path).toBe("/"))
  expect(view!.text()).toContain("Join a team using an invitation")
  expect(view!.text()).not.toContain("Create a team")
  expect(fake.central.members).not.toHaveBeenCalled()
})



test("site admins can edit a hosted plan's quotas and inspect self-hosted limits", async () => {
  const fake = fakeCentral({ siteAdmin: true })
  fake.central.superAgentAvailability.mockResolvedValue({ enabled: true })
  await router.push("/admin/plan-quotas")
  mountShell(fake)
  await settled(() => expect(page().find('select[name="plan"]').exists()).toBe(true))
  const choose = (plan: string) => page().get('select[name="plan"]').setValue(plan)
  const input = (field: string) => page().get<HTMLInputElement>(`input[name="${field}"]`)
  await choose("go")
  await input("maxMembers").setValue("7")
  await choose("pro")
  const creditLabelId = input("superAgentTokens").attributes("aria-labelledby")
  expect(page().get(`[id="${creditLabelId}"]`).text()).toBe("Monthly credits")
  await input("superAgentTokens").setValue("9007199254740992")
  expect(button("Save").attributes("disabled")).toBeDefined()
  await input("superAgentTokens").setValue("250")
  await input("turnBytes").setValue("")
  await input("maxActiveSessions").setValue("0")
  await page().get("form").trigger("submit")
  await flushPromises()
  expect(fake.central.updatePlanQuota).toHaveBeenCalledExactlyOnceWith("pro", {
    maxActiveSessions: 0, maxTurnsPerSession: null, maxMembers: null, turnBytes: null, superAgentTokens: 250, teamTurnServers: true,
  })
  expect(page().get('[role="status"]').text()).toBe("Plan quotas saved.")
  await choose("go")
  expect(input("maxMembers").element.value).toBe("7")
  await choose("selfHosted")
  expect(input("superAgentTokens").attributes("disabled")).toBeDefined()
  expect(button("Save")).toBeUndefined()
})

test("credit rates persist across plans and retry failed loads and saves", async () => {
  const fake = fakeCentral({ siteAdmin: true })
  fake.central.superAgentAvailability.mockResolvedValue({ enabled: true })
  fake.central.creditRates.mockRejectedValueOnce(new Error("Unable to load rates"))
  await router.push("/admin/plan-quotas")
  mountShell(fake)
  await settled(() => expect(page().get('[role="alert"]').text()).toBe("Unable to load rates"))
  await button("Try again").trigger("click")
  const input = (name: string) => page().get<HTMLInputElement>(`input[name="${name}"]`)
  await settled(() => expect(input("cacheRead").element.value).toBe("1"))
  for (const value of ["", "-1", "0.0000001", "1000000000000"]) {
    await input("input").setValue(value)
    expect(button("Save rates").attributes("disabled")).toBeDefined()
  }
  await input("input").setValue("0.000001")
  await input("output").setValue("2.5")
  await input("cacheRead").setValue("0")
  await input("cacheWrite").setValue("1.2500")
  await page().get('select[name="plan"]').setValue("go")
  fake.central.updateCreditRates.mockRejectedValueOnce(new Error("Unable to save rates"))
  await button("Save rates").trigger("click")
  await settled(() => expect(page().get('[role="alert"]').text()).toBe("Unable to save rates"))
  await button("Save rates").trigger("click")
  await settled(() => expect(page().get('[role="status"]').text()).toBe("Credit rates saved."))
  expect(fake.central.updateCreditRates).toHaveBeenLastCalledWith({ input: "0.000001", output: "2.5", cacheRead: "0", cacheWrite: "1.25" })
  expect(fake.central.updatePlanQuota).not.toHaveBeenCalled()
  await router.push("/admin/settings")
  await router.push("/admin/plan-quotas")
  await settled(() => expect(input("cacheWrite").element.value).toBe("1.25"))
  expect(button("Save rates").attributes("disabled")).toBeDefined()
})

test("site admins can configure the site-wide subscription free trial duration", async () => {
  const fake = fakeCentral({ siteAdmin: true })
  fake.central.trialSettings.mockRejectedValueOnce(new Error("Unable to load trial settings"))
  await router.push("/admin/plan-quotas")
  mountShell(fake)
  await settled(() => expect(page().get('[role="alert"]').text()).toBe("Unable to load trial settings"))
  await button("Try again").trigger("click")
  const input = () => page().get<HTMLInputElement>('input[name="trialDays"]')
  await settled(() => expect(input().element.value).toBe("7"))
  expect(button("Save trial").attributes("disabled")).toBeDefined()

  await input().setValue("731")
  await button("Save trial").trigger("click")
  await flushPromises()
  expect(input().attributes("aria-invalid")).toBe("true")
  expect(page().get('[role="alert"]').text()).toBe("Enter a whole number between 0 and 730.")
  expect(fake.central.updateTrialSettings).not.toHaveBeenCalled()

  await input().setValue("14")
  fake.central.updateTrialSettings.mockRejectedValueOnce(new Error("Unable to save trial"))
  await button("Save trial").trigger("click")
  await settled(() => expect(page().get('[role="alert"]').text()).toBe("Unable to save trial"))
  await button("Save trial").trigger("click")
  await settled(() => expect(page().get('[role="status"]').text()).toBe("Trial settings saved."))
  expect(fake.central.updateTrialSettings).toHaveBeenLastCalledWith({ trialDays: 14 })
  expect(button("Save trial").attributes("disabled")).toBeDefined()

  await input().setValue("0")
  await button("Save trial").trigger("click")
  await settled(() => expect(fake.central.updateTrialSettings).toHaveBeenLastCalledWith({ trialDays: 0 }))
})

test("editing other quotas preserves the hidden monthly credit allowance", async () => {
  const fake = fakeCentral({ siteAdmin: true })
  fake.state.planQuotas.find(plan => plan.plan === "free")!.superAgentTokens = 375
  await router.push("/admin/plan-quotas")
  mountShell(fake)
  await settled(() => expect(page().find('input[name="maxMembers"]').exists()).toBe(true))
  expect(page().find('input[name="superAgentTokens"]').exists()).toBe(false)
  expect(page().find('input[name="cacheRead"]').exists()).toBe(false)
  expect(fake.central.creditRates).not.toHaveBeenCalled()
  await page().get('input[name="maxMembers"]').setValue("7")
  await page().get("form").trigger("submit")
  await flushPromises()
  expect(fake.central.updatePlanQuota).toHaveBeenCalledWith("free", expect.objectContaining({ maxMembers: 7, superAgentTokens: 375 }))
})

test("terms URLs can be configured independently and cleared without changing other site settings", async () => {
  const fake = fakeCentral({ siteAdmin: true, teams: [], site: { termsOfServiceUrl: "https://example.test/terms" } })
  await router.push("/admin/settings")
  mountShell(fake)
  await flushPromises()
  expect(page().get<HTMLInputElement>('[name="terms-of-service-url"]').element.value).toBe("https://example.test/terms")
  expect(button("Save").attributes("disabled")).toBeDefined()
  await page().get('[name="terms-of-service-url"]').setValue("")
  await page().get('[name="privacy-terms-url"]').setValue("https://example.test/privacy")
  expect(button("Save").attributes("disabled")).toBeUndefined()
  await page().get("form").trigger("submit")
  await flushPromises()
  expect(fake.central.updateSiteSettings).toHaveBeenLastCalledWith({ siteName: "DeskFleet", announcement: "", allowTeamCreation: true, telemetryEnabled: false, termsOfServiceUrl: "", privacyTermsUrl: "https://example.test/privacy" })
  expect(button("Save").attributes("disabled")).toBeDefined()
  await page().get('[name="privacy-terms-url"]').setValue("")
  await page().get("form").trigger("submit")
  await flushPromises()
  expect(fake.state.site.termsOfServiceUrl).toBe("")
  expect(fake.state.site.privacyTermsUrl).toBe("")
})

test("administration navigation opens one settings section at a time", async () => {
  const fake = fakeCentral({ siteAdmin: true, teams: [] })
  await router.push("/admin")
  mountShell(fake)
  await settled(() => expect(page().find('[name="site-name"]').exists()).toBe(true))
  expect(fake.central.turnSettings).not.toHaveBeenCalled()
  const nav = page().get('nav[aria-label="Settings sections"]')
  expect(nav.findAll("a").map(link => link.text())).toEqual(["Site settings", "Usage trends", "Accounts", "TURN servers", "Cloudflare TURN", "Plan quotas", "Manual grants", "Deletion requests"])
  await nav.findAll("a").find(link => link.text() === "Usage trends")!.trigger("click")
  await settled(() => expect(page().get("h1").text()).toBe("Usage trends"))
  expect(router.currentRoute.value.path).toBe("/admin/usage")
  expect(fake.central.usageTrends).toHaveBeenCalledWith("30d")
  await nav.findAll("a").find(link => link.text() === "Accounts")!.trigger("click")
  await settled(() => expect(page().get("h1").text()).toBe("Accounts"))
  expect(router.currentRoute.value.path).toBe("/admin/accounts")
  expect(fake.central.registrationPolicy).toHaveBeenCalledOnce()
  expect(fake.central.turnSettings).not.toHaveBeenCalled()
  await nav.findAll("a").find(link => link.text() === "TURN servers")!.trigger("click")
  await settled(() => expect(page().get("h1").text()).toBe("TURN servers"))
  expect(fake.central.turnSettings).toHaveBeenCalledOnce()
  expect(fake.central.cloudflareTurnSettings).not.toHaveBeenCalled()
  await nav.findAll("a").find(link => link.text() === "Cloudflare TURN")!.trigger("click")
  await settled(() => expect(page().get("h1").text()).toBe("Cloudflare TURN"))
  expect(fake.central.cloudflareTurnSettings).toHaveBeenCalledOnce()
  await nav.findAll("a").find(link => link.text() === "Plan quotas")!.trigger("click")
  await settled(() => expect(page().get("h1").text()).toBe("Plan quotas"))
  expect(fake.central.planQuotas).toHaveBeenCalledOnce()
  await nav.findAll("a").find(link => link.text() === "Manual grants")!.trigger("click")
  await settled(() => expect(page().get("h1").text()).toBe("Manual grants"))
  expect(fake.central.billingTeams).toHaveBeenCalledOnce()
  await nav.findAll("a").find(link => link.text() === "Deletion requests")!.trigger("click")
  await settled(() => expect(page().get("h1").text()).toBe("Deletion requests"))
  expect(fake.central.deletionRequests).toHaveBeenCalledOnce()
})

test("an ordinary Team admin has no site menu entry and direct navigation never loads admin settings", async () => {
  const fake = fakeCentral()
  mountShell(fake)
  await flushPromises()
  await page().get('[data-account-menu] button').trigger("click")
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).not.toContain("Site administration")
  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" })
  await router.push("/admin")
  await flushPromises()
  expect(page().get('[role="alert"]').text()).toBe("Site administrator access is required.")
  expect(page().find("form").exists()).toBe(false)
  expect(fake.central.siteSettings).not.toHaveBeenCalled()
  expect(fake.central.turnSettings).not.toHaveBeenCalled()
})

test("site administrators can toggle ALTCHA without changing public registration", async () => {
  const fake = fakeCentral({ siteAdmin: true, teams: [] })
  await router.push("/admin/accounts")
  mountShell(fake)
  const captcha = () => page().findAll('[role="switch"]').find(control => page().get(`[id="${control.attributes("aria-labelledby")}"]`).text() === "ALTCHA verification")!
  await settled(() => expect(captcha().attributes("aria-checked")).toBe("false"))
  await captcha().trigger("click")
  await settled(() => expect(captcha().attributes("aria-checked")).toBe("true"))
  expect(fake.central.updateCaptcha).toHaveBeenCalledExactlyOnceWith(true)
  expect(fake.central.updateRegistration).not.toHaveBeenCalled()
})

test("direct usage trends navigation never loads aggregates for ordinary members", async () => {
  const fake = fakeCentral()
  await router.push("/admin/usage")
  mountShell(fake)
  await flushPromises()
  expect(page().get('[role="alert"]').text()).toBe("Site administrator access is required.")
  expect(fake.central.usageTrends).not.toHaveBeenCalled()
})

test.each(["darwin", "linux", "win32"] as const)("%s keeps public site settings but does not expose administration to a site admin", async platform => {
  const fake = fakeCentral({ siteAdmin: true, teams: [], site: { siteName: "Studio fleet", announcement: "Maintenance on Sunday", allowTeamCreation: false } })
  mountShell(fake, platform)
  await flushPromises()
  expect(document.title).toBe("Studio fleet")
  expect(view!.text()).toContain("Maintenance on Sunday")
  expect(view!.text()).toContain("Join a team using an invitation")
  expect(view!.text()).not.toContain("Create a team")
  await page().get('button[aria-label="Ada"]').trigger("click")
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).not.toContain("Site administration")
  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" })
  await router.push("/admin")
  await flushPromises()
  expect(router.currentRoute.value.path).toBe("/")
  expect(page().find('[name="site-name"]').exists()).toBe(false)
  expect(fake.central.siteSettings).not.toHaveBeenCalled()
  expect(fake.central.updateSiteSettings).not.toHaveBeenCalled()
  expect(fake.central.turnSettings).not.toHaveBeenCalled()
})

test("direct administration navigation handles denied server access and removes the form after role refresh", async () => {
  const fake = fakeCentral({ siteAdmin: true, teams: [] })
  fake.central.siteSettings.mockRejectedValueOnce(new HttpError(403, "Site administrator access was revoked"))
  await router.push("/admin")
  mountShell(fake)
  await flushPromises()
  expect(page().get('[role="alert"]').text()).toBe("Site administrator access was revoked")
  expect(page().find('[name="site-name"]').exists()).toBe(false)
  await button("Try again").trigger("click")
  await flushPromises()
  expect(page().find("form").exists()).toBe(true)
  await page().get('[name="site-name"]').setValue("Unsaved name")
  fake.central.updateSiteSettings.mockRejectedValueOnce(new HttpError(403, "Site administrator access was revoked"))
  await page().get("form").trigger("submit")
  await flushPromises()
  expect(page().get('[role="alert"]').text()).toBe("Site administrator access was revoked")
  expect(page().get<HTMLInputElement>('[name="site-name"]').element.value).toBe("Unsaved name")
  fake.state.siteAdmin = false
  fake.emit({ type: "accountChanged" })
  await flushPromises()
  expect(page().find("form").exists()).toBe(false)
  expect(page().get('[role="alert"]').text()).toBe("Site administrator access is required.")
})

test("team creation stays hidden in the Team menu when disabled", async () => {
  const fake = fakeCentral({ site: { siteName: "Studio", announcement: "", allowTeamCreation: false } })
  mountShell(fake)
  await flushPromises()
  await page().get('[data-account-menu] button').trigger("click")
  const entries = page().findAll('[role="menuitem"]').map(item => item.text())
  expect(entries).not.toContain("Create a team")
  expect(entries).toContain("Join a team")
})

test("direct administration navigation is preserved when an existing machine mounts", async () => {
  const fake = fakeCentral({ siteAdmin: true, machines: [machineFixture("m1", "team-1", "Build server", false)] })
  Object.assign(fake.central, {
    catalog: vi.fn(async () => ({ machineId: "m1", lastObservedAt: "2026-10-27T00:00:00Z", snapshot: { teamId: "team-1", machineId: "m1", machineName: "Build server", workspaces: [] } })),
    sessions: vi.fn(async () => []),
    rpc: vi.fn(async () => { throw new Error("Offline") }),
  })
  await router.push("/admin")
  mountShell(fake)
  await settled(() => expect(page().find('[name="site-name"]').exists()).toBe(true))
  expect(router.currentRoute.value.path).toBe("/admin/settings")
  expect(fake.central.siteSettings).toHaveBeenCalledOnce()
})
