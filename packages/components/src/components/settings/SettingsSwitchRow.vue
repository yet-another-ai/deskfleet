<script setup lang="ts">
import { useI18n } from "vue-i18n"
import UiButton from "../common/UiButton.vue"
import UiSwitch from "../common/UiSwitch.vue"
import SettingsRow from "./SettingsRow.vue"

defineProps<{
  id: string
  name?: string
  label: string
  description: string
  modelValue: boolean
  disabled: boolean
  status?: string
  retry?: () => void
}>()
defineEmits<{ "update:modelValue": [enabled: boolean] }>()
const { t } = useI18n()
</script>

<template>
  <SettingsRow :label :label-id="`${id}-label`" :description-id="`${id}-description`">
    <template #description>{{ description }}</template>
    <span v-if="status" role="status" class="text-[13px] text-ui-text-muted">{{ status }}</span>
    <UiButton v-if="retry" type="button" @click="retry()">{{ t("settings.retryLoad") }}</UiButton>
    <slot />
    <UiSwitch
      :aria-labelledby="`${id}-label`"
      :aria-describedby="`${id}-description`"
      :name
      :model-value
      :disabled
      class="ml-2 disabled:cursor-default"
      @update:model-value="$emit('update:modelValue', $event)"
    />
  </SettingsRow>
</template>
