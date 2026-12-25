<script setup lang="ts">
import { fileSize } from "../../services/file-format.ts"
import UsageMeter from "./UsageMeter.vue"

function formatCount(value: number): string {
  return String(value)
}
</script>

<template>
  <Story title="Foundational/Display & Badges/UsageMeter" auto-props-disabled>
    <Variant title="Normal Allowance">
      <UsageMeter
        label="Relayed traffic"
        hint="Encrypted relay bandwidth used by remote sessions this billing period."
        :used="3_221_225_472"
        :limit="10_737_418_240"
        :format="fileSize"
        caption="7.0 GB remaining · Resets Nov 1, 2026"
      />
    </Variant>

    <Variant title="Warning Over Eighty Percent">
      <UsageMeter
        label="Active sessions"
        hint="Unarchived sessions across enrolled machines. Archive a session to free capacity while keeping its history."
        :used="21"
        :limit="25"
        :format="formatCount"
      />
    </Variant>

    <Variant title="Limit Reached Danger">
      <UsageMeter
        label="Team members"
        hint="Maximum members included in the current plan."
        :used="10"
        :limit="10"
        :format="formatCount"
        caption="Seat limit reached"
      />
    </Variant>

    <Variant title="Unlimited Allowance">
      <UsageMeter
        label="Relayed traffic"
        hint="Enterprise teams have unmetered relay traffic."
        :used="42_949_672_960"
        :limit="null"
        :format="fileSize"
      />
    </Variant>
  </Story>
</template>
