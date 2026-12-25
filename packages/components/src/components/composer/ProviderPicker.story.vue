<script setup lang="ts">
import { storyProviders } from "../../../histoire/fixtures.ts"
import ProviderPicker from "./ProviderPicker.vue"

interface ProviderPickerState {
  selected: string
  disabled: boolean
}

const providerOptions = storyProviders.map(provider => ({
  value: provider.id,
  label: provider.name,
}))

function makeState(overrides: Partial<ProviderPickerState> = {}): ProviderPickerState {
  return {
    selected: "claude-code",
    disabled: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Interactive & Collapsible/Pickers & Menus/ProviderPicker">
    <Variant title="Default" :init-state="() => makeState()">
      <template #default="{ state }">
        <ProviderPicker
          v-model="state.selected"
          :providers="storyProviders"
          :disabled="state.disabled"
        />
      </template>
      <template #controls="{ state }">
        <HstSelect v-model="state.selected" title="Selected Provider" :options="providerOptions" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant title="Disabled" :init-state="() => makeState({ selected: 'cursor', disabled: true })">
      <template #default="{ state }">
        <ProviderPicker
          v-model="state.selected"
          :providers="storyProviders"
          :disabled="state.disabled"
        />
      </template>
      <template #controls="{ state }">
        <HstSelect v-model="state.selected" title="Selected Provider" :options="providerOptions" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>
  </Story>
</template>
