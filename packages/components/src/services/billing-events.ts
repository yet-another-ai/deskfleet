import { BILLING_ERROR_CODES, type BillingInterval, type BillingPlan, type CheckoutSelection } from "@deskfleet/client/billing"
import { CentralRequestError } from "@deskfleet/client/request-diagnostics"

type CheckoutMetadata = { target_plan: CheckoutSelection["plan"]; interval: BillingInterval; start: CheckoutSelection["start"]; request_id: string }
type PortalMetadata = { source: "manage" | "payment_recovery" }
export type BillingReturn = "checkout_success" | "checkout_cancel" | "portal"

export interface BillingAnalyticsEvents {
  billing_entry_clicked: { source: "sidebar" | "team_menu"; current_plan?: BillingPlan; action?: "upgrade" | "view" }
  billing_plans_viewed: { current_plan: BillingPlan; can_manage: boolean; payments_available: boolean; has_subscription: boolean; enterprise_contact_available: boolean }
  billing_checkout: CheckoutMetadata & { outcome: "started" | "failed"; reason?: string }
  billing_portal: PortalMetadata & { outcome: "started" | "failed"; reason?: string }
  billing_payment_recovery_viewed: { subscription_status: "past_due" | "unpaid" | "incomplete" }
  billing_returned: { source: BillingReturn }
  billing_enterprise_contact_clicked: Record<string, never>
}

/** An untrusted return marker describes navigation, never a verified conversion. */
export function billingReturn(value: string | null): BillingReturn | undefined {
  return value === "checkout_success" || value === "checkout_cancel" || value === "portal" ? value : undefined
}

/** Do not send exception messages, Stripe URLs, or arbitrary provider codes. */
export function billingFailure(reason: unknown): string {
  if (!(reason instanceof CentralRequestError) || reason.diagnostics.kind !== "http") return "network_or_open_failed"
  const { apiErrorCode, status } = reason.diagnostics
  if (apiErrorCode && BILLING_ERROR_CODES.has(apiErrorCode)) return apiErrorCode
  if (status === 401 || status === 403) return "access_denied"
  if (status !== undefined && status >= 500) return "server_error"
  return "request_rejected"
}
