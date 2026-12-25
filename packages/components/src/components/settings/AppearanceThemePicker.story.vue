<script setup lang="ts">
import type { AppearanceSettings } from "@deskfleet/client/appearance"
import AppearanceThemePicker from "./AppearanceThemePicker.vue"

interface PickerState {
  modelValue: AppearanceSettings["theme"]
  disabled: boolean
}

function makeState(overrides: Partial<PickerState> = {}): PickerState {
  return {
    modelValue: "light",
    disabled: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Interactive & Collapsible/Pickers & Menus/AppearanceThemePicker">
    <Variant title="Default" :init-state="() => makeState()">
      <template #default="{ state }">
        <AppearanceThemePicker v-model="state.modelValue" :disabled="state.disabled" />
      </template>
      <template #controls="{ state }">
        <HstSelect v-model="state.modelValue" title="Theme" :options="['light', 'dark', 'system']" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant title="Disabled" :init-state="() => makeState({ modelValue: 'system', disabled: true })">
      <template #default="{ state }">
        <AppearanceThemePicker v-model="state.modelValue" :disabled="state.disabled" />
      </template>
      <template #controls="{ state }">
        <HstSelect v-model="state.modelValue" title="Theme" :options="['light', 'dark', 'system']" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>
  </Story>
</template>
