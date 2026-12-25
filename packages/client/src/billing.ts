export type BillingPlan = "free" | "solo" | "go" | "pro" | "enterprise" | "selfHosted"
export type HostedPlan = Exclude<BillingPlan, "selfHosted">
export type PaidPlan = "solo" | "go" | "pro"
/** Site-wide credits per token, encoded as exact decimal strings. */
export interface CreditRates {
  input: string
  output: string
  cacheRead: string
  cacheWrite: string
}
export interface PlanQuota {
  /** Null is unlimited. Zero prevents new use of this allowance. */
  maxActiveSessions: number | null
  maxTurnsPerSession: number | null
  maxMembers: number | null
  turnBytes: number | null
  superAgentTokens: number | null
  teamTurnServers: boolean
}
export type PlanCatalogEntry = PlanQuota & { plan: HostedPlan }
export type BillingInterval = "month" | "year"
/** Fixed provider-independent failures shared by IPC diagnostics and billing recovery. */
export const BILLING_ERROR_CODES: ReadonlySet<string> = new Set([
  "payments_unavailable", "subscription_exists", "checkout_finished", "checkout_pending",
  "trial_unavailable", "member_limit", "payment_required", "payment_provider_unavailable", "invalid_portal_configuration",
])
export interface CheckoutSelection {
  plan: PaidPlan
  start: "trial" | "immediate"
}
export interface CheckoutRequest extends CheckoutSelection {
  interval: BillingInterval
  requestId: string
}
export interface BillingPrice {
  plan: PaidPlan
  interval: BillingInterval
  unitAmount: number
  currency: string
}
/** Site-wide free-trial duration applied to eligible paid subscriptions. Zero disables trials. */
export interface TrialSettings {
  trialDays: number
}
/** Public hosted offers, without Team-specific usage or subscription state. */
export interface PublicPricing {
  planCatalog: PlanCatalogEntry[]
  prices: BillingPrice[] | null
  paymentsAvailable: boolean
  trialDays: number
  enterpriseContactEmail: string | null
}

export function formatBillingPrice(value: BillingPrice, language: string): string {
  const formatter = new Intl.NumberFormat(language, { style: "currency", currency: value.currency, currencyDisplay: "code" })
  // Stripe keeps ISK and UGX in hundredths even when Intl displays no fractional digits.
  const digits = ["isk", "ugx"].includes(value.currency.toLowerCase()) ? 2 : (formatter.resolvedOptions().maximumFractionDigits ?? 2)
  return formatter.format(value.unitAmount / 10 ** digits)
}

export interface TeamBilling {
  /** Configured Stripe prices; null during another refresh or after a provider failure. */
  prices?: BillingPrice[] | null
  plan: BillingPlan
  limits: PlanQuota
  planCatalog: PlanCatalogEntry[]
  usage: { activeSessionCount: number; memberCount: number; relayedBytes: string }
  period: { start: string; end: string } | null
  nextResetAt: string | null
  enterpriseOverride: boolean
  manualGrant?: { plan: HostedPlan; expiresAt: string | null } | null
  subscription: { plan: PaidPlan; status: string; paidThrough: string | null; cancelAtPeriodEnd: boolean } | null
  paymentsAvailable: boolean
  canManageBilling: boolean
  /** Site-wide free-trial duration in days (0 when disabled). */
  trialDays?: number
  /** True when this Team can start a paid subscription with the configured free trial. */
  trialEligible?: boolean
  /** Sales mailbox for Enterprise contact. Null/undefined when unset. */
  enterpriseContactEmail?: string | null
}
export interface AdminTeamBilling {
  id: string
  name: string
  /** The Team Owner, for identifying Teams with the same name. */
  owner: { id: string; name: string; email: string }
  billing: TeamBilling
}
export interface AdminTeamBillingPage {
  teams: AdminTeamBilling[]
  nextCursor: string | null
}
export interface AdminTeamBillingQuery {
  /** The last Team ID of the previous page. Omit for the first page. */
  cursor?: string
  /** Matches the Team name or the owner's name or email. */
  search?: string
  limit?: number
}
