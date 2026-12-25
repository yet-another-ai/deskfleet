<script setup lang="ts">
import UiCheckbox from "./UiCheckbox.vue"

interface CheckboxState {
  modelValue: boolean
  name: string
  value: string
  disabled: boolean
  required: boolean
}

function makeState(overrides: Partial<CheckboxState> = {}): CheckboxState {
  return {
    modelValue: false,
    name: "show-hidden",
    value: "yes",
    disabled: false,
    required: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Foundational/Inputs & Actions/UiCheckbox">
    <Variant title="Default" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <label class="inline-flex items-center gap-2 text-sm cursor-pointer">
          <UiCheckbox
            v-model="state.modelValue"
            :name="state.name"
            :value="state.value"
            :disabled="state.disabled"
            :required="state.required"
          />
          <span>Show hidden files ({{ state.modelValue ? "Checked" : "Unchecked" }})</span>
        </label>
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.modelValue" title="Checked" />
        <HstText v-model="state.name" title="Name" />
        <HstText v-model="state.value" title="Value" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstCheckbox v-model="state.required" title="Required" />
      </template>
    </Variant>

    <Variant title="Disabled" :init-state="() => makeState({ modelValue: true, disabled: true })" auto-props-disabled>
      <template #default="{ state }">
        <label class="inline-flex items-center gap-2 text-sm cursor-pointer">
          <UiCheckbox
            v-model="state.modelValue"
            :name="state.name"
            :value="state.value"
            :disabled="state.disabled"
            :required="state.required"
          />
          <span>Show hidden files ({{ state.modelValue ? "Checked" : "Unchecked" }})</span>
        </label>
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.modelValue" title="Checked" />
        <HstText v-model="state.name" title="Name" />
        <HstText v-model="state.value" title="Value" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstCheckbox v-model="state.required" title="Required" />
      </template>
    </Variant>
  </Story>
</template>
