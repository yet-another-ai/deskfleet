<script setup lang="ts">
import UiNumberField from "./UiNumberField.vue"

interface NumberFieldState {
  modelValue: number
  name: string
  min: number
  max: number
  unit: string
  disabled: boolean
  required: boolean
}

function makeState(overrides: Partial<NumberFieldState> = {}): NumberFieldState {
  return {
    modelValue: 15,
    name: "interval-minutes",
    min: 1,
    max: 120,
    unit: "",
    disabled: false,
    required: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Foundational/Inputs & Actions/UiNumberField">
    <Variant title="Default" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex items-center gap-3">
          <UiNumberField
            v-model="state.modelValue"
            :name="state.name"
            :min="state.min"
            :max="state.max"
            :unit="state.unit || undefined"
            :disabled="state.disabled"
            :required="state.required"
          />
          <span class="text-xs text-ui-text-muted">Value: {{ state.modelValue }}</span>
        </div>
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.modelValue" title="Value" />
        <HstText v-model="state.name" title="Name" />
        <HstNumber v-model="state.min" title="Min" />
        <HstNumber v-model="state.max" title="Max" />
        <HstText v-model="state.unit" title="Unit" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstCheckbox v-model="state.required" title="Required" />
      </template>
    </Variant>

    <Variant title="Disabled" :init-state="() => makeState({ modelValue: 30, disabled: true })" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex items-center gap-3">
          <UiNumberField
            v-model="state.modelValue"
            :name="state.name"
            :min="state.min"
            :max="state.max"
            :unit="state.unit || undefined"
            :disabled="state.disabled"
            :required="state.required"
          />
          <span class="text-xs text-ui-text-muted">Value: {{ state.modelValue }}</span>
        </div>
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.modelValue" title="Value" />
        <HstText v-model="state.name" title="Name" />
        <HstNumber v-model="state.min" title="Min" />
        <HstNumber v-model="state.max" title="Max" />
        <HstText v-model="state.unit" title="Unit" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstCheckbox v-model="state.required" title="Required" />
      </template>
    </Variant>
  </Story>
</template>
