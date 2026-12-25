<script setup lang="ts">
import type { TeamBilling } from "@deskfleet/client/billing"
import { defineComponent, h, provide, type PropType } from "vue"
import { freeBilling } from "../../../histoire/billing-fixtures.ts"
import { accountSessionKey, useAccountSession } from "../../composables/useAccountSession.ts"
import AccountFooter from "./AccountFooter.vue"
import SidebarNavigation from "./SidebarNavigation.vue"

const paidOwnerBilling: TeamBilling = { ...freeBilling, plan: "pro" }
const memberBilling: TeamBilling = { ...freeBilling, canManageBilling: false }
const selfHostedBilling: TeamBilling = { ...freeBilling, plan: "selfHosted", paymentsAvailable: false }

const BillingNavHarness = defineComponent({
  name: "BillingNavHarness",
  props: {
    billing: {
      type: Object as PropType<TeamBilling>,
      required: true,
    },
  },
  setup(props) {
    const account = useAccountSession()!
    provide(accountSessionKey, {
      ...account,
      central: {
        ...account.central,
        billing: async () => props.billing,
      },
    })
    return () => h(
      "aside",
      { class: "flex h-[600px] w-[260px] flex-col border border-ui-border bg-ui-sidebar pt-3" },
      [
        h(SidebarNavigation),
        h("div", { class: "min-h-0 flex-1 overflow-y-auto" }),
        h(AccountFooter),
      ],
    )
  },
})
</script>

<template>
  <Story title="Navigation/Billing" auto-props-disabled>
    <Variant title="Free Owner">
      <BillingNavHarness :billing="freeBilling" />
    </Variant>

    <Variant title="Paid Owner">
      <BillingNavHarness :billing="paidOwnerBilling" />
    </Variant>

    <Variant title="Member">
      <BillingNavHarness :billing="memberBilling" />
    </Variant>

    <Variant title="Self Hosted">
      <BillingNavHarness :billing="selfHostedBilling" />
    </Variant>
  </Story>
</template>
