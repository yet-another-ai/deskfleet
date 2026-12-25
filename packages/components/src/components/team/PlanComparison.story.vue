<script setup lang="ts">
import type { TeamBilling } from "@deskfleet/client/billing"
import { quotaFixture } from "../../test/plan-quotas.ts"
import { freeBilling } from "../../../histoire/billing-fixtures.ts"
import PlanComparison from "./PlanComparison.vue"

const freeTrialBilling: TeamBilling = {
  ...freeBilling,
  trialDays: 7,
  trialEligible: true,
}

const subscribedBilling: TeamBilling = {
  ...freeBilling,
  plan: "go",
  limits: quotaFixture.go,
}
</script>

<template>
  <Story title="Settings/PlanComparison" auto-props-disabled>
    <Variant title="Free">
      <PlanComparison interval="month" :billing="freeBilling" :offers="true" :show-super-agent="false" />
    </Variant>

    <Variant title="Free Trial">
      <PlanComparison interval="month" :billing="freeTrialBilling" :offers="true" :show-super-agent="false" />
    </Variant>

    <Variant title="Member">
      <PlanComparison interval="month" :billing="freeBilling" :offers="false" :show-super-agent="false" />
    </Variant>

    <Variant title="Subscribed">
      <PlanComparison interval="month" :billing="subscribedBilling" :offers="false" :show-super-agent="false" />
    </Variant>

    <Variant title="Annual">
      <PlanComparison interval="year" :billing="freeBilling" :offers="true" :show-super-agent="false" />
    </Variant>
  </Story>
</template>
