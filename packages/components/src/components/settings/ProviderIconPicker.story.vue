<script setup lang="ts">
import ProviderIconPicker from "./ProviderIconPicker.vue"

interface PickerState {
  template: string
  modelValue: string | undefined
  disabled: boolean
}

function makeState(overrides: Partial<PickerState> = {}): PickerState {
  return {
    template: "claude-code",
    modelValue: undefined,
    disabled: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Interactive & Collapsible/Pickers & Menus/ProviderIconPicker">
    <Variant title="Default" :init-state="() => makeState()">
      <template #default="{ state }">
        <ProviderIconPicker v-model="state.modelValue" :template="state.template" :disabled="state.disabled" />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.template" title="Template" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant title="Disabled" :init-state="() => makeState({ template: 'codex', modelValue: 'openai', disabled: true })">
      <template #default="{ state }">
        <ProviderIconPicker v-model="state.modelValue" :template="state.template" :disabled="state.disabled" />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.template" title="Template" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>
  </Story>
</template>
