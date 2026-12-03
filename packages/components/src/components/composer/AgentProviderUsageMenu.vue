<script setup lang="ts">
import { useI18n } from "vue-i18n"
import { UiMenuSub } from "../common/ui-menu.ts"
import AgentProviderUsageBody from "./AgentProviderUsageBody.vue"
import { useAgentProviderUsage } from "./useAgentProviderUsage.ts"

const props = defineProps<{ providerId: string; open: boolean; prefetch?: boolean }>()
const emit = defineEmits<{ "update:open": [value: boolean] }>()
const { t } = useI18n()
const { items, loading, error, load } = useAgentProviderUsage(() => props.providerId, () => props.open, () => Boolean(props.prefetch))
</script>

<template>
  <UiMenuSub :label="t('composer.viewUsage')" :open="open" :loading="loading" data-agent-view-usage
    content-class="max-h-[min(22rem,var(--reka-popper-available-height))] w-68 max-w-[calc(100vw-16px)]"
    scroll-content-class="p-3" :content-attrs="{ 'data-agent-usage-menu': '' }" @update:open="emit('update:open', $event)"
  >
    <AgentProviderUsageBody :provider-id="providerId" :items="items" :loading="loading" :error="error" in-menu @reload="load(true)" />
  </UiMenuSub>
</template>
