import { planCatalogFixture, quotaFixture } from "../../test/plan-quotas.ts"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import type { TeamBilling } from "@deskfleet/client/billing"
import { deserializeCentralRequestError, HttpError, serializeCentralRequestError } from "@deskfleet/client/request-diagnostics"
import { accountSessionKey, createAccountSession, type AccountSession } from "../../composables/useAccountSession.ts"
import { platformClientKey, usePlatformClient } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { fakeCentral, billingFixture } from "../../test/central.ts"
import TeamPlansUsage from "./TeamPlansUsage.vue"
import PlansUsageSettings from "../settings/PlansUsageSettings.vue"
import { trackEvent } from "../../services/analytics.ts"

vi.mock("../../services/analytics.ts", () => ({ trackEvent: vi.fn(), beginAnalyticsPlanRefresh: () => () => {} }))

let view: VueWrapper | undefined
let session: AccountSession | undefined
afterEach(() => { view?.unmount(); view = undefined; session?.dispose(); session = undefined; vi.clearAllMocks(); vi.unstubAllGlobals() })
const usage = () => view!.getComponent(TeamPlansUsage)
const metric = (key: string) => usage().get(`[data-team-usage="${key}"]`)

async function setup(configure?: (fake: ReturnType<typeof fakeCentral>) => void, options?: { mobile?: boolean }) {
  view?.unmount()
  session?.dispose()
  const fake = fakeCentral({ teams: [
    { id: "team-1", name: "Design team", role: "member" },
    { id: "team-2", name: "Engineering team", role: "member" },
  ] })
  configure?.(fake)
  session = createAccountSession(fake.central)
  await flushPromises()
  const host = { ...usePlatformClient(), ...(options?.mobile ? { mobile: true } : {}) }
  view = mount(PlansUsageSettings, { global: { plugins: [i18n], provide: { [accountSessionKey as symbol]: session, [platformClientKey as symbol]: host } } })
  await flushPromises()
  return fake
}

const free = (usage = { relayedBytes: "0", activeSessionCount: 3, memberCount: 3 }): TeamBilling => ({
  ...billingFixture(usage), plan: "free", limits: quotaFixture.free, paymentsAvailable: true,
})
const viaDesktop = (error: HttpError) => deserializeCentralRequestError(serializeCentralRequestError(error)!)
const button = (label: string) => usage().findAll("button").find(value => value.text() === label)

test.each([["0", "0 B"], ["1610612736", "1.5 GiB"]])("unlimited relay shows %s used without a bar that reads as a limit", async (bytes, formatted) => {
  const fake = await setup(fake => fake.central.billing.mockResolvedValue(billingFixture({ relayedBytes: bytes, activeSessionCount: 0, memberCount: 1 })))
  expect(fake.central.billing).toHaveBeenCalledExactlyOnceWith("team-1")
  expect(usage().get("h1").text()).toBe("Plans & Usages")
  expect(usage().get("[data-team-plan]").text()).toContain("Self-hosted")
  expect(metric("traffic").get("h3").text()).toBe("Relayed traffic")
  expect(metric("traffic").get("[data-team-usage-amount]").text()).toBe(formatted)
  expect(metric("traffic").text()).toContain("Unlimited")
  expect(metric("traffic").find('[role="progressbar"]').exists()).toBe(false)
})

test.each([[0, 0], [8, 4]])("%s active sessions and %s members are counts against unlimited allowances", async (activeSessionCount, memberCount) => {
  await setup(fake => fake.central.billing.mockResolvedValue(billingFixture({ relayedBytes: "0", activeSessionCount, memberCount })))
  for (const [key, label, count] of [["sessions", "Active Sessions", activeSessionCount], ["members", "Team members", memberCount]] as const) {
    expect(metric(key).get("h3").text()).toBe(label)
    expect(metric(key).get("[data-team-usage-amount]").text()).toBe(String(count))
    expect(metric(key).text()).toContain("Unlimited")
    expect(metric(key).find('[role="progressbar"]').exists()).toBe(false)
  }
  expect(metric("turns").text()).toContain("Unlimited")
})

test("failed usage requests can be retried without showing zero or reporting an unhandled global error", async () => {
  const reportError = vi.fn()
  vi.stubGlobal("reportError", reportError)
  const fake = await setup(fake => fake.central.billing
    .mockRejectedValueOnce(new HttpError(401, "Unauthorized", undefined, "unauthorized"))
    .mockResolvedValueOnce(billingFixture({ relayedBytes: "2048", activeSessionCount: 3, memberCount: 2 })))
  expect(reportError).not.toHaveBeenCalled()
  expect(usage().get('[role="alert"]').text()).toBe("Could not load usage.")
  expect(usage().find("[data-team-usage-amount]").exists()).toBe(false)
  await button("Retry")!.trigger("click")
  await flushPromises()
  expect(fake.central.billing).toHaveBeenCalledTimes(2)
  expect(usage().find('[role="alert"]').exists()).toBe(false)
  expect(metric("traffic").get("[data-team-usage-amount]").text()).toBe("2.0 KiB")
  expect(metric("sessions").get("[data-team-usage-amount]").text()).toBe("3")
  expect(metric("members").get("[data-team-usage-amount]").text()).toBe("2")
})

test("switching teams clears the previous usage while the new request loads", async () => {
  const fake = await setup(fake => fake.central.billing.mockResolvedValue(billingFixture({ relayedBytes: "1610612736", activeSessionCount: 8, memberCount: 4 })))
  const next = Promise.withResolvers<TeamBilling>()
  fake.central.billing.mockReturnValueOnce(next.promise)
  await session!.selectTeam("team-2")
  await flushPromises()
  expect(fake.central.billing).toHaveBeenLastCalledWith("team-2")
  expect(usage().get('[role="status"]').text()).toBe("Loading usage…")
  expect(usage().find("[data-team-usage-amount]").exists()).toBe(false)
  expect(usage().text()).not.toContain("1.5 GiB")
  next.resolve(billingFixture({ relayedBytes: "0", activeSessionCount: 0, memberCount: 1 }))
  await flushPromises()
  expect(metric("traffic").get("[data-team-usage-amount]").text()).toBe("0 B")
  expect(metric("members").get("[data-team-usage-amount]").text()).toBe("1")
})

test("a late usage response from the previous team cannot replace the selected team's usage", async () => {
  const previous = Promise.withResolvers<TeamBilling>()
  const fake = await setup(fake => fake.central.billing.mockReturnValueOnce(previous.promise))
  fake.central.billing.mockResolvedValueOnce(billingFixture({ relayedBytes: "2048", activeSessionCount: 3, memberCount: 2 }))
  await session!.selectTeam("team-2")
  await flushPromises()
  expect(metric("traffic").get("[data-team-usage-amount]").text()).toBe("2.0 KiB")
  previous.resolve(billingFixture({ relayedBytes: "1610612736", activeSessionCount: 8, memberCount: 4 }))
  await flushPromises()
  expect(metric("traffic").get("[data-team-usage-amount]").text()).toBe("2.0 KiB")
  expect(metric("sessions").get("[data-team-usage-amount]").text()).toBe("3")
})

test("Free shows finite limits, relay as not included, and no billing actions for members", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue(free()))
  expect(metric("sessions").get("[data-team-usage-amount]").text()).toBe("3 / 3")
  expect(metric("sessions").get('[role="progressbar"]').attributes("aria-valuenow")).toBe("100")
  expect(metric("members").get("[data-team-usage-amount]").text()).toBe("3 / 3")
  expect(metric("traffic").text()).toContain("Not included")
  expect(metric("traffic").find("[data-team-usage-amount]").exists()).toBe(false)
  expect(metric("turns").text()).toContain("30 per Session")
  expect(usage().find("[data-billing-offer]").exists()).toBe(false)
  expect(usage().text()).toContain("The Team owner can upgrade this Team.")
  expect(usage().findAll("[data-plan-comparison]")).toHaveLength(4)
})

test("metered relay shows the remaining allowance and next reset", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue({
    ...billingFixture({ relayedBytes: String(1610612736), activeSessionCount: 1, memberCount: 1 }), plan: "go",
    limits: quotaFixture.go, nextResetAt: "2026-11-28T00:00:00Z",
  }))
  expect(metric("traffic").get("[data-team-usage-amount]").text()).toBe("1.5 GiB / 2.0 GiB")
  expect(metric("traffic").get('[role="progressbar"]').attributes("aria-valuenow")).toBe("75")
  expect(metric("traffic").text()).toContain("512 MiB left")
  expect(metric("traffic").text()).toContain("Resets")
})

test("Team admins choose an offer and reuse its checkout request id when retrying", async () => {
  const fake = await setup(fake => {
    fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true })
    fake.central.checkout.mockRejectedValue(new Error("Try checkout again"))
  })
  expect(usage().findAll("[data-billing-offer]").map(offer => offer.attributes("data-billing-offer"))).toEqual(["solo", "go", "pro"])
  expect(usage().get("[data-billing-interval-option='month']").attributes("aria-pressed")).toBe("true")
  await button("Upgrade to Go")!.trigger("click"); await flushPromises()
  expect(usage().get('[role="alert"]').text()).toBe("Try checkout again")
  await button("Upgrade to Go")!.trigger("click"); await flushPromises()
  expect(fake.central.checkout).toHaveBeenCalledTimes(2)
  expect(fake.central.checkout.mock.calls[1]).toEqual(fake.central.checkout.mock.calls[0])
  expect(fake.central.checkout.mock.calls[0]).toEqual(["team-1", { plan: "go", requestId: expect.any(String), interval: "month", start: "immediate" }])
})

test.each([false, true])("returning to an earlier offer creates a new checkout after its replacement (first result uncertain: %s)", async uncertain => {
  const fake = await setup(fake => {
    fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true })
    if (uncertain) fake.central.checkout.mockRejectedValueOnce(new Error("Response lost"))
  })
  for (const label of ["Upgrade to Go", "Upgrade to Pro", "Upgrade to Go"]) {
    await button(label)!.trigger("click"); await flushPromises()
  }
  const calls = fake.central.checkout.mock.calls
  expect(calls.map(([team, request]) => [team, request.plan])).toEqual([["team-1", "go"], ["team-1", "pro"], ["team-1", "go"]])
  expect(calls[2]![1].requestId).not.toBe(calls[0]![1].requestId)
})

test.each(["web", "desktop"])("an explicitly finished checkout on %s gets a new request id on the next attempt", async platform => {
  const fake = await setup(fake => {
    fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true })
    const finished = new HttpError(409, "Start a new checkout request", undefined, "checkout_finished")
    fake.central.checkout
      .mockRejectedValueOnce(new Error("Response lost"))
      .mockRejectedValueOnce(platform === "desktop" ? viaDesktop(finished) : finished)
  })
  for (let attempt = 0; attempt < 3; attempt++) {
    await button("Upgrade to Go")!.trigger("click"); await flushPromises()
  }
  const calls = fake.central.checkout.mock.calls
  expect(calls[1]).toEqual(calls[0])
  expect(calls[2]![1].requestId).not.toBe(calls[1]![1].requestId)
})

test("annual billing creates a yearly checkout and keeps monthly request ids separate", async () => {
  const fake = await setup(fake => {
    fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true })
    fake.central.checkout.mockRejectedValue(new Error("Try checkout again"))
  })
  await usage().get("[data-billing-interval-option='year']").trigger("click")
  expect(usage().get("[data-billing-interval-option='year']").attributes("aria-pressed")).toBe("true")
  expect(usage().text()).toContain("Billed annually")
  expect(usage().get('[data-plan-comparison="solo"]').text()).toContain("1 GiB")
  expect(usage().get('[data-plan-comparison="go"]').text()).toContain("2 GiB")
  expect(usage().get('[data-plan-comparison="pro"]').text()).toContain("20 GiB")
  expect(usage().get('[data-plan-comparison="free"]').text()).toContain("Current plan")
  expect(usage().findAll("[data-plan-team-turn]").map(row => [row.attributes("data-plan-team-turn"), row.get("dd").text()])).toEqual([["false", "Not included"], ["false", "Not included"], ["false", "Not included"], ["true", "Included"]])
  await button("Upgrade to Go")!.trigger("click"); await flushPromises()
  expect(fake.central.checkout.mock.calls[0]).toEqual(["team-1", { plan: "go", requestId: expect.any(String), interval: "year", start: "immediate" }])
  const yearlyId = fake.central.checkout.mock.calls[0]![1].requestId
  await usage().get("[data-billing-interval-option='month']").trigger("click")
  await button("Upgrade to Go")!.trigger("click"); await flushPromises()
  expect(fake.central.checkout.mock.calls[1]).toEqual(["team-1", { plan: "go", requestId: expect.any(String), interval: "month", start: "immediate" }])
  expect(fake.central.checkout.mock.calls[1]![1].requestId).not.toBe(yearlyId)
})

test("configured Enterprise contact is offered without checkout", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue({
    ...free(), canManageBilling: true, enterpriseContactEmail: "sales@example.test",
  }))
  const offer = usage().get('[data-billing-offer="enterprise"]')
  expect(offer.text()).toContain("Enterprise")
  expect(offer.get("a").attributes("href")).toBe("mailto:sales@example.test")
  expect(offer.get("a").text()).toContain("Contact us")
})

test("Enterprise contact does not replace the member upgrade hint", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue({
    ...free(), enterpriseContactEmail: "sales@example.test",
  }))
  expect(usage().get('[data-billing-offer="enterprise"]').get("a").attributes("href")).toBe("mailto:sales@example.test")
  expect(usage().find("[data-billing-offer='go']").exists()).toBe(false)
  expect(usage().text()).toContain("The Team owner can upgrade this Team.")
})

test("Enterprise contact is hidden when unset or already granted", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true }))
  expect(usage().find('[data-billing-offer="enterprise"]').exists()).toBe(false)
  await setup(fake => fake.central.billing.mockResolvedValue({
    ...billingFixture(), plan: "enterprise", enterpriseOverride: true, paymentsAvailable: true, canManageBilling: true,
    enterpriseContactEmail: "sales@example.test",
  }))
  expect(usage().find('[data-billing-offer="enterprise"]').exists()).toBe(false)
  expect(usage().find("[data-billing-offer]").exists()).toBe(false)
})

test("a failed renewal offers billing admins the payment recovery action", async () => {
  const fake = await setup(fake => fake.central.billing.mockResolvedValue({
    ...billingFixture(), plan: "go", paymentsAvailable: true, canManageBilling: true,
    limits: quotaFixture.go,
    subscription: { plan: "go", status: "past_due", paidThrough: "2026-11-01T00:00:00Z", cancelAtPeriodEnd: false },
  }))
  expect(usage().get("[data-team-plan]").text()).toContain("Payment issue")
  expect(usage().find("[data-billing-offer]").exists()).toBe(false)
  await button("Update payment")!.trigger("click"); await flushPromises()
  expect(fake.central.billingPortal).toHaveBeenCalledExactlyOnceWith("team-1")
  expect(trackEvent).toHaveBeenCalledWith("billing_payment_recovery_viewed", { subscription_status: "past_due" })
  expect(trackEvent).toHaveBeenCalledWith("billing_portal", { outcome: "started", source: "payment_recovery" })
  expect(vi.mocked(trackEvent).mock.calls.filter(([name]) => name === "billing_portal")).toHaveLength(1)
})

test("plans are viewed once after loading and do not become a paid conversion on focus", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true }))
  expect(trackEvent).toHaveBeenCalledWith("billing_plans_viewed", {
    current_plan: "free", can_manage: true, payments_available: true, has_subscription: false, enterprise_contact_available: false,
  })
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect(vi.mocked(trackEvent).mock.calls.filter(([name]) => name === "billing_plans_viewed")).toHaveLength(1)
  expect(vi.mocked(trackEvent).mock.calls.map(([name]) => name)).not.toContain("billing_invoice_paid")
})

test("checkout funnel captures the selected interval and request identity, never a paid conversion", async () => {
  const opened = Promise.withResolvers<void>()
  const fake = await setup(fake => {
    fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true })
    fake.central.checkout.mockReturnValueOnce(opened.promise)
  })
  await usage().get("[data-billing-interval-option='year']").trigger("click")
  expect(vi.mocked(trackEvent).mock.calls.map(([name]) => name)).not.toContain("billing_interval_selected")
  await button("Upgrade to Go")!.trigger("click")
  const metadata = { outcome: "started" as const, target_plan: "go" as const, interval: "year" as const, start: "immediate" as const, request_id: fake.central.checkout.mock.calls[0]![1].requestId }
  expect(trackEvent).toHaveBeenCalledWith("billing_checkout", metadata)
  await usage().get("[data-billing-interval-option='month']").trigger("click")
  opened.resolve()
  await flushPromises()
  expect(vi.mocked(trackEvent).mock.calls.filter(([name]) => name === "billing_checkout")).toEqual([["billing_checkout", metadata]])
  expect(vi.mocked(trackEvent).mock.calls.map(([name]) => name)).not.toContain("billing_invoice_paid")
})

test("checkout retries report bounded failure categories without exception text", async () => {
  const fake = await setup(fake => {
    fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true })
    fake.central.checkout.mockRejectedValueOnce(new HttpError(409, "private Stripe URL and customer info", undefined, "checkout_pending"))
  })
  await button("Upgrade to Pro")!.trigger("click"); await flushPromises()
  const metadata = { target_plan: "pro" as const, interval: "month" as const, start: "immediate" as const, request_id: fake.central.checkout.mock.calls[0]![1].requestId }
  expect(trackEvent).toHaveBeenCalledWith("billing_checkout", { outcome: "failed", ...metadata, reason: "checkout_pending" })
  await button("Upgrade to Pro")!.trigger("click"); await flushPromises()
  expect(trackEvent).toHaveBeenCalledWith("billing_checkout", { outcome: "started", ...metadata })
  expect(vi.mocked(trackEvent).mock.calls.filter(([, metadata]) => (metadata as { outcome?: string }).outcome === "started")).toHaveLength(2)
  expect(JSON.stringify(vi.mocked(trackEvent).mock.calls)).not.toContain("private")
})

test("Enterprise contact records intent without the configured email", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue({ ...free(), enterpriseContactEmail: "private@example.test" }))
  await usage().get('[data-billing-offer="enterprise"] a').trigger("click")
  expect(trackEvent).toHaveBeenCalledWith("billing_enterprise_contact_clicked", {})
  expect(JSON.stringify(vi.mocked(trackEvent).mock.calls)).not.toContain("private@example.test")
})

test("Portal failure is reported separately from opening a Portal", async () => {
  await setup(fake => {
    fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true, subscription: { plan: "go", status: "past_due", paidThrough: null, cancelAtPeriodEnd: false } })
    fake.central.billingPortal.mockRejectedValue(new Error("private opening failure"))
  })
  await button("Update payment")!.trigger("click"); await flushPromises()
  expect(trackEvent).toHaveBeenCalledWith("billing_portal", { outcome: "failed", source: "payment_recovery", reason: "network_or_open_failed" })
  expect(vi.mocked(trackEvent).mock.calls.filter(([, metadata]) => (metadata as { outcome?: string }).outcome === "started")).toEqual([["billing_portal", { outcome: "started", source: "payment_recovery" }]])
})

test("leaving settings keeps the Checkout start and does not add a completion event", async () => {
  const opened = Promise.withResolvers<void>()
  await setup(fake => {
    fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true })
    fake.central.checkout.mockReturnValueOnce(opened.promise)
  })
  await button("Upgrade to Go")!.trigger("click")
  const started = vi.mocked(trackEvent).mock.calls.filter(([name]) => name === "billing_checkout")
  view!.unmount(); view = undefined
  opened.resolve()
  await flushPromises()
  expect(vi.mocked(trackEvent).mock.calls.filter(([name]) => name === "billing_checkout")).toEqual(started)
  expect(started).toEqual([["billing_checkout", expect.objectContaining({ outcome: "started", target_plan: "go", interval: "month" })]])
})

test("an earlier account's pending Checkout is not attributed to its replacement", async () => {
  const opened = Promise.withResolvers<void>()
  await setup(fake => {
    fake.central.billing.mockResolvedValue({ ...free(), canManageBilling: true })
    fake.central.checkout.mockReturnValueOnce(opened.promise)
  })
  await button("Upgrade to Go")!.trigger("click")
  session!.account.value = { ...session!.account.value, user: { ...session!.account.value.user!, id: "replacement-user" } }
  opened.resolve()
  await flushPromises()
  expect(vi.mocked(trackEvent).mock.calls.filter(([name]) => name === "billing_checkout")).toEqual([
    ["billing_checkout", expect.objectContaining({ outcome: "started", target_plan: "go", interval: "month" })],
  ])
})

test("comparison uses server allowances for the current plan and stays visible to subscribers", async () => {
  await setup(fake => {
    fake.central.superAgentAvailability.mockResolvedValue({ enabled: true })
    fake.central.billing.mockResolvedValue({
      ...free(), plan: "go", canManageBilling: true,
      limits: { ...quotaFixture.go, turnBytes: 4_294_967_296 },
      planCatalog: planCatalogFixture().map(entry => entry.plan === "go" ? { ...entry, turnBytes: 4_294_967_296 }
        : entry.plan === "pro" ? { ...entry, teamTurnServers: false, superAgentTokens: 98765, turnBytes: 512 } : entry),
      subscription: { plan: "go", status: "active", paidThrough: "2026-12-01T00:00:00Z", cancelAtPeriodEnd: false },
    })
  })
  const current = usage().get('[data-plan-comparison="go"]')
  expect(current.text()).toContain("Current plan")
  expect(current.text()).toContain("4 GiB")
  const pro = usage().get('[data-plan-comparison="pro"]')
  expect(pro.get("[data-plan-team-turn]").attributes("data-plan-team-turn")).toBe("false")
  expect(metric("tokens").get("h3").text()).toBe("Monthly credits")
  expect(pro.findAll("dt").map(term => term.text())).toContain("Monthly credits")
  expect(pro.text()).toContain("98765")
  expect(pro.text()).toContain("512 B")
  expect(current.text()).toContain("Unlimited")
  expect(current.find("button").exists()).toBe(false)
  expect(usage().findAll("[data-plan-comparison]")).toHaveLength(4)
  expect(button("Manage billing")).toBeDefined()
})

test("a closed rollout hides credit allowances across usage and the catalog", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue(free()))
  expect(usage().find("[data-team-usage=tokens]").exists()).toBe(false)
  expect(usage().text()).not.toContain("Monthly credits")
  expect(usage().findAll("[data-plan-comparison]")).toHaveLength(4)
})

test.each([
  ["usd", 500, "USD 5.00"],
  ["jpy", 500, "JPY 500"],
  ["isk", 50000, "ISK 500"],
])("Stripe %s prices display in the correct currency units and switch by billing interval", async (currency, unitAmount, expected) => {
  await setup(fake => fake.central.billing.mockResolvedValue({
    ...free(), canManageBilling: true,
    prices: [
      { plan: "go", interval: "month", unitAmount, currency },
      { plan: "go", interval: "year", unitAmount: 5000, currency: "usd" },
    ],
  }))
  const go = () => usage().get('[data-plan-comparison="go"]').text().replaceAll("\u00a0", " ")
  expect(go()).toContain(expected)
  expect(go()).toContain("/ month")
  await usage().get("[data-billing-interval-option='year']").trigger("click")
  expect(go()).toContain("USD 50.00")
  expect(go()).toContain("/ year")
  expect(go()).toContain("2 GiB")
})

test("unavailable prices do not hide current usage or invent a paid price", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue({ ...free(), prices: null }))
  expect(metric("members").text()).toContain("3 / 3")
  expect(usage().get('[data-plan-comparison="go"]').text()).toContain("Price temporarily unavailable")
})

test("mobile hides plans, billing actions, and prices while keeping Team usage meters", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue({
    ...free({ relayedBytes: "0", activeSessionCount: 2, memberCount: 3 }),
    canManageBilling: true,
    enterpriseContactEmail: "sales@example.test",
    subscription: { plan: "go", status: "past_due", paidThrough: "2026-11-01T00:00:00Z", cancelAtPeriodEnd: false },
    prices: [{ plan: "go", interval: "month", unitAmount: 500, currency: "usd" }],
  }), { mobile: true })
  expect(usage().get("h1").text()).toBe("Usage")
  expect(metric("traffic").text()).toContain("Not included")
  expect(metric("traffic").text()).not.toContain("Upgrade for relay")
  expect(metric("sessions").get("[data-team-usage-amount]").text()).toBe("2 / 3")
  expect(metric("members").get("[data-team-usage-amount]").text()).toBe("3 / 3")
  expect(metric("turns").text()).toContain("30 per Session")
  expect(usage().find("[data-plan-comparison]").exists()).toBe(false)
  expect(usage().find("[data-billing-interval]").exists()).toBe(false)
  expect(usage().find("[data-billing-offer]").exists()).toBe(false)
  expect(usage().text()).not.toContain("Free")
  expect(usage().text()).not.toContain("Manage billing")
  expect(usage().text()).not.toContain("Update payment")
  expect(usage().text()).not.toContain("Compare plans")
  expect(usage().text()).not.toContain("USD 5.00")
  expect(trackEvent).not.toHaveBeenCalled()
})

test("trial and immediate checkout use separate request IDs and retry the selected offer", async () => {
  const fake = await setup(fake => fake.central.billing.mockResolvedValue({
    ...free(),
    canManageBilling: true,
    trialDays: 7,
    trialEligible: true,
    prices: [
      { plan: "go", interval: "month", unitAmount: 500, currency: "usd" },
      { plan: "pro", interval: "month", unitAmount: 1500, currency: "usd" },
    ],
  }))
  const goCard = usage().get('[data-plan-comparison="go"]')
  expect(goCard.text()).toContain("7-day free trial · Payment method required")
  const [trial, pay] = goCard.findAll("button")
  expect(trial!.text()).toBe("Start 7-day free trial")
  expect(pay!.text()).toBe("Pay now (Alipay accepted)")
  expect(pay!.attributes("aria-label")).toContain(pay!.text())
  expect(pay!.find("img").exists()).toBe(true)
  expect(usage().get('[data-plan-comparison="pro"]').findAll("button")).toHaveLength(2)
  fake.central.checkout.mockRejectedValueOnce(new Error("Response lost")).mockRejectedValueOnce(new Error("Response lost"))
  for (const choice of [trial!, pay!, pay!]) {
    await choice.trigger("click")
    await flushPromises()
  }
  const [first, second, retry] = fake.central.checkout.mock.calls
  expect(first).toEqual(["team-1", { plan: "go", start: "trial", interval: "month", requestId: expect.any(String) }])
  expect(second).toEqual(["team-1", { plan: "go", start: "immediate", interval: "month", requestId: expect.any(String) }])
  expect(second![1].requestId).not.toBe(first![1].requestId)
  expect(retry).toEqual(second)
  expect(trackEvent).toHaveBeenCalledWith("billing_checkout", expect.objectContaining({ outcome: "started", start: "trial" }))
  expect(trackEvent).toHaveBeenCalledWith("billing_checkout", expect.objectContaining({ outcome: "started", start: "immediate" }))
})

test.each([
  ["web", false], ["web", true], ["desktop", true],
] as const)("a rejected trial stays hidden on %s without starting a paid subscription (summary still eligible: %s)", async (platform, trialEligible) => {
  const fake = await setup(fake => {
    const billing = { ...free(), canManageBilling: true, trialDays: 7 }
    fake.central.billing.mockResolvedValueOnce({ ...billing, trialEligible: true }).mockResolvedValue({ ...billing, trialEligible })
    const rejection = new HttpError(409, "stale", undefined, "trial_unavailable")
    fake.central.checkout.mockRejectedValueOnce(platform === "desktop" ? viaDesktop(rejection) : rejection)
  })
  await usage().get("[data-billing-interval-option='year']").trigger("click")
  await usage().get('[data-plan-comparison="pro"] button').trigger("click")
  await flushPromises()
  expect(fake.central.checkout).toHaveBeenCalledExactlyOnceWith("team-1", { plan: "pro", start: "trial", interval: "year", requestId: expect.any(String) })
  expect(fake.central.billing).toHaveBeenCalledTimes(2)
  expect(usage().get('[role="alert"]').text()).toContain("can no longer start a free trial")
  expect(trackEvent).toHaveBeenCalledWith("billing_checkout", expect.objectContaining({ outcome: "failed", reason: "trial_unavailable" }))
  expect(button("Upgrade to Pro")).toBeDefined()
  expect(button("Pay now (Alipay accepted)")).toBeUndefined()
})

test("Solo displays 1 GiB relay and 1-member cap, and requires 1 or fewer members to subscribe", async () => {
  const overLimit = await setup(fake => fake.central.billing.mockResolvedValue({
    ...free({ relayedBytes: "0", activeSessionCount: 1, memberCount: 2 }),
    canManageBilling: true,
    prices: [
      { plan: "solo", interval: "month", unitAmount: 200, currency: "usd" },
      { plan: "go", interval: "month", unitAmount: 500, currency: "usd" },
    ],
  }))
  const soloCard = () => usage().get('[data-plan-comparison="solo"]')
  expect(soloCard().text()).toContain("Solo")
  expect(soloCard().text()).toContain("1 GiB")
  expect(soloCard().text()).toContain("Requires 1 or fewer Team members.")
  expect(soloCard().get("button").attributes("disabled")).toBeDefined()
  await soloCard().get("button").trigger("click"); await flushPromises()
  expect(overLimit.central.checkout).not.toHaveBeenCalled()

  const singleMember = await setup(fake => fake.central.billing.mockResolvedValue({
    ...free({ relayedBytes: "0", activeSessionCount: 1, memberCount: 1 }),
    canManageBilling: true,
    prices: [{ plan: "solo", interval: "month", unitAmount: 200, currency: "usd" }],
  }))
  expect(soloCard().text()).not.toContain("Requires 1 or fewer Team members.")
  expect(soloCard().get("button").attributes("disabled")).toBeUndefined()
  await button("Upgrade to Solo")!.trigger("click"); await flushPromises()
  expect(singleMember.central.checkout).toHaveBeenCalledExactlyOnceWith("team-1", {
    plan: "solo", requestId: expect.any(String), interval: "month", start: "immediate",
  })
})

test("trialing subscriptions distinguish scheduled billing from trial cancellation", async () => {
  await setup(fake => fake.central.billing.mockResolvedValue({
    ...billingFixture(),
    plan: "go",
    limits: quotaFixture.go,
    paymentsAvailable: true,
    canManageBilling: true,
    trialDays: 7,
    trialEligible: false,
    subscription: { plan: "go", status: "trialing", paidThrough: "2026-12-07T00:00:00Z", cancelAtPeriodEnd: false },
  }))
  expect(usage().get("[data-team-plan]").text()).toContain("Free trial · Bills")
  expect(usage().find("[data-billing-offer]").exists()).toBe(false)

  await setup(fake => fake.central.billing.mockResolvedValue({
    ...billingFixture(),
    plan: "pro",
    limits: quotaFixture.pro,
    paymentsAvailable: true,
    canManageBilling: true,
    trialDays: 7,
    trialEligible: false,
    subscription: { plan: "pro", status: "trialing", paidThrough: "2026-12-07T00:00:00Z", cancelAtPeriodEnd: true },
  }))
  expect(usage().get("[data-team-plan]").text()).toContain("Trial ends")
})
