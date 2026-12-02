<script setup lang="ts">
import SpringSurface from "../common/SpringSurface.ts"
import { ChevronRight, LoaderCircle } from "@lucide/vue"
import { DropdownMenuPortal, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "reka-ui"
import { useI18n } from "vue-i18n"
import UiScrollArea from "../common/UiScrollArea.vue"
import AgentProviderUsageBody from "./AgentProviderUsageBody.vue"
import { useAgentProviderUsage } from "./useAgentProviderUsage.ts"

const props = defineProps<{ providerId: string; open: boolean; prefetch?: boolean }>()
const emit = defineEmits<{ "update:open": [value: boolean] }>()
const { t } = useI18n()
const { items, loading, error, load } = useAgentProviderUsage(
  () => props.providerId,
  () => props.open,
  () => Boolean(props.prefetch),
)
</script>

<template>
  <DropdownMenuSub :open="open" @update:open="emit('update:open', $event)">
    <DropdownMenuSubTrigger as="button" type="button" data-agent-view-usage class="ui-menu-item gap-3 focus:outline-none" :class="open && 'bg-ui-hover'">
      <span class="flex-1 text-left">{{ t("composer.viewUsage") }}</span>
      <LoaderCircle v-if="loading" :size="13" class="shrink-0 animate-spin text-ui-text-muted" aria-hidden="true" />
      <ChevronRight :size="14" class="shrink-0 text-ui-text-faint" aria-hidden="true" />
    </DropdownMenuSubTrigger>
    <DropdownMenuPortal>
      <DropdownMenuSubContent :as="SpringSurface" data-agent-usage-menu :aria-label="t('composer.viewUsage')" :side-offset="4" :collision-padding="8" class="ui-menu z-50 flex max-h-[min(22rem,var(--reka-popper-available-height))] w-68 max-w-[calc(100vw-16px)] flex-col overflow-hidden p-0">
        <UiScrollArea :focusable="false" fade-size="sm" class="min-h-0 flex-auto" content-class="p-3">
          <AgentProviderUsageBody
            :provider-id="providerId"
            :items="items"
            :loading="loading"
            :error="error"
            in-menu
            @reload="load(true)"
          />
        </UiScrollArea>
      </DropdownMenuSubContent>
    </DropdownMenuPortal>
  </DropdownMenuSub>
</template>
