<script setup lang="ts">
import UiSwitch from "./UiSwitch.vue"

interface SwitchState {
  modelValue: boolean
  name: string
  disabled: boolean
}

function makeState(overrides: Partial<SwitchState> = {}): SwitchState {
  return {
    modelValue: false,
    name: "keep-awake",
    disabled: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Foundational/Inputs & Actions/UiSwitch">
    <Variant title="Default" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <label class="inline-flex items-center gap-3 text-sm cursor-pointer">
          <UiSwitch
            v-model="state.modelValue"
            :name="state.name"
            :disabled="state.disabled"
          />
          <span>Keep system awake while sessions run ({{ state.modelValue ? "On" : "Off" }})</span>
        </label>
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.modelValue" title="Enabled" />
        <HstText v-model="state.name" title="Name" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant title="Disabled" :init-state="() => makeState({ modelValue: true, disabled: true })" auto-props-disabled>
      <template #default="{ state }">
        <label class="inline-flex items-center gap-3 text-sm cursor-pointer">
          <UiSwitch
            v-model="state.modelValue"
            :name="state.name"
            :disabled="state.disabled"
          />
          <span>Keep system awake while sessions run ({{ state.modelValue ? "On" : "Off" }})</span>
        </label>
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.modelValue" title="Enabled" />
        <HstText v-model="state.name" title="Name" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>
  </Story>
</template>
