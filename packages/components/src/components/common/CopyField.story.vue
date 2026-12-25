<script setup lang="ts">
import CopyField from "./CopyField.vue"

interface CopyFieldState {
  label: string
  value: string
  multiline: boolean
}

function makeState(overrides: Partial<CopyFieldState> = {}): CopyFieldState {
  return {
    label: "Enrollment Token",
    value: "df_machine_tok_98a7bc654321fedcba",
    multiline: false,
    ...overrides,
  }
}

const multilineValue = `[service]\nserver_url = "https://fleet.deskfleet.dev"\nmachine_id = "machine-prod-01"\nauth_token = "df_machine_tok_98a7bc654321fedcba"`
</script>

<template>
  <Story title="Foundational/Inputs & Actions/CopyField">
    <Variant title="Single Line" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <CopyField :label="state.label" :value="state.value" :multiline="state.multiline" />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstTextarea v-model="state.value" title="Value" />
        <HstCheckbox v-model="state.multiline" title="Multiline" />
      </template>
    </Variant>

    <Variant
      title="Multiline"
      :init-state="() => makeState({ label: 'Headless Service Configuration', value: multilineValue, multiline: true })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <CopyField :label="state.label" :value="state.value" :multiline="state.multiline" />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstTextarea v-model="state.value" title="Value" />
        <HstCheckbox v-model="state.multiline" title="Multiline" />
      </template>
    </Variant>
  </Story>
</template>
