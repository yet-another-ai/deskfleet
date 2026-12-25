<script setup lang="ts">
import { defineComponent, h, provide, type PropType } from "vue"
import type { TeamBilling } from "@deskfleet/client/billing"
import type { Team } from "@deskfleet/client/central"
import { quotaFixture } from "../../test/plan-quotas.ts"
import { freeBilling } from "../../../histoire/billing-fixtures.ts"
import { accountSessionKey, useAccountSession } from "../../composables/useAccountSession.ts"
import TeamPlansUsage from "./TeamPlansUsage.vue"

const defaultTeam: Team = { id: "team-1", name: "Design team", role: "owner" }

const trialEligibleBilling: TeamBilling = {
  ...freeBilling,
  trialDays: 7,
  trialEligible: true,
}

const trialingBilling: TeamBilling = {
  ...freeBilling,
  plan: "go",
  limits: quotaFixture.go,
  trialDays: 7,
  trialEligible: false,
  subscription: { plan: "go", status: "trialing", paidThrough: "2026-12-07T00:00:00Z", cancelAtPeriodEnd: false },
}

const trialCanceledBilling: TeamBilling = {
  ...freeBilling,
  plan: "pro",
  limits: quotaFixture.pro,
  trialDays: 7,
  trialEligible: false,
  subscription: { plan: "pro", status: "trialing", paidThrough: "2026-12-07T00:00:00Z", cancelAtPeriodEnd: true },
}

const memberBilling: TeamBilling = {
  ...freeBilling,
  canManageBilling: false,
}

const subscribedBilling: TeamBilling = {
  ...freeBilling,
  plan: "go",
  limits: quotaFixture.go,
  subscription: { plan: "go", status: "active", paidThrough: "2026-12-01T00:00:00Z", cancelAtPeriodEnd: false },
}

const unavailablePricesBilling: TeamBilling = {
  ...freeBilling,
  prices: null,
}

const TeamPlansUsageHost = defineComponent({
  name: "TeamPlansUsageHost",
  props: {
    team: {
      type: Object as PropType<Team>,
      required: true,
    },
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
    return () => h("div", { style: "max-width: 768px; margin: 0 auto" }, [h(TeamPlansUsage, { team: props.team })])
  },
})
</script>

<template>
  <Story title="Settings/TeamPlansUsage" auto-props-disabled>
    <Variant title="Owner">
      <TeamPlansUsageHost :team="defaultTeam" :billing="freeBilling" />
    </Variant>

    <Variant title="Trial Eligible">
      <TeamPlansUsageHost :team="defaultTeam" :billing="trialEligibleBilling" />
    </Variant>

    <Variant title="Trialing">
      <TeamPlansUsageHost :team="defaultTeam" :billing="trialingBilling" />
    </Variant>

    <Variant title="Trial Canceled">
      <TeamPlansUsageHost :team="defaultTeam" :billing="trialCanceledBilling" />
    </Variant>

    <Variant title="Member">
      <TeamPlansUsageHost :team="defaultTeam" :billing="memberBilling" />
    </Variant>

    <Variant title="Subscribed">
      <TeamPlansUsageHost :team="defaultTeam" :billing="subscribedBilling" />
    </Variant>

    <Variant title="Unavailable Prices">
      <TeamPlansUsageHost :team="defaultTeam" :billing="unavailablePricesBilling" />
    </Variant>
  </Story>
</template>
