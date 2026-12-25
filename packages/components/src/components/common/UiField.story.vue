<script setup lang="ts">
import UiField from "./UiField.vue"

interface FieldState {
  value: string
  label: string
  type: "text" | "password" | "email"
  hint: string
  multiline: boolean
  readonly: boolean
  disabled: boolean
}

function makeState(overrides: Partial<FieldState> = {}): FieldState {
  return {
    value: "",
    label: "Display name",
    type: "text",
    hint: "",
    multiline: false,
    readonly: false,
    disabled: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Foundational/Inputs & Actions/UiField">
    <Variant title="Text" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <div class="max-w-sm">
          <UiField
            v-model="state.value"
            :label="state.label"
            :type="state.type"
            :hint="state.hint || undefined"
            :multiline="state.multiline"
            :readonly="state.readonly"
            :disabled="state.disabled"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstSelect v-model="state.type" title="Type" :options="['text', 'password', 'email']" />
        <HstCheckbox v-model="state.multiline" title="Multiline" />
        <HstCheckbox v-model="state.readonly" title="Readonly" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstText v-model="state.hint" title="Hint" />
      </template>
    </Variant>

    <Variant
      title="Password With Hint"
      :init-state="() => makeState({
        label: 'New password',
        type: 'password',
        hint: '15–128 characters. Spaces and password managers are welcome.',
      })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <div class="max-w-sm">
          <UiField
            v-model="state.value"
            :label="state.label"
            :type="state.type"
            :hint="state.hint || undefined"
            :multiline="state.multiline"
            :readonly="state.readonly"
            :disabled="state.disabled"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstSelect v-model="state.type" title="Type" :options="['text', 'password', 'email']" />
        <HstCheckbox v-model="state.multiline" title="Multiline" />
        <HstCheckbox v-model="state.readonly" title="Readonly" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstText v-model="state.hint" title="Hint" />
      </template>
    </Variant>
  </Story>
</template>
