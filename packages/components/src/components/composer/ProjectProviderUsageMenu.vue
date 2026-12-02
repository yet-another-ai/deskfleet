<script setup lang="ts">
import SpringSurface from "../common/SpringSurface.ts"
import { ChevronDown, ChevronRight, LoaderCircle } from "@lucide/vue"
import { DropdownMenuPortal, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "reka-ui"
import { computed, useId } from "vue"
import { useI18n } from "vue-i18n"
import type { SuperAgentUsageRole, SuperAgentUsageTarget } from "../../services/super-agent-usage.ts"
import UiScrollArea from "../common/UiScrollArea.vue"
import AgentProviderUsageBody, { type AgentProviderUsageOwner } from "./AgentProviderUsageBody.vue"
import { useAgentProviderUsageMap, type AgentProviderUsageState } from "./useAgentProviderUsage.ts"

const props = defineProps<{
  targets: readonly [SuperAgentUsageTarget, SuperAgentUsageTarget]
  open: boolean
  prefetch?: boolean
  touch?: boolean
}>()
const emit = defineEmits<{ "update:open": [value: boolean] }>()
const { t } = useI18n()
const panelId = useId()

const { stateOf, anyLoading } = useAgentProviderUsageMap(
  () => props.targets.map(target => ({
    providerId: target.providerId,
    supportsUsage: target.supportsUsage,
    prefetch: true,
  })),
  () => props.open,
  () => Boolean(props.prefetch),
)

function displayName(target: SuperAgentUsageTarget): string {
  return target.name || t("superAgent.noSelection")
}

const targetSummary = computed(() => props.targets.map(displayName).join(" · "))

function roleLabel(role: SuperAgentUsageRole): string {
  return t(role === "coordinator" ? "superAgent.routingProvider" : "superAgent.executionProvider")
}

function ownerOf(target: SuperAgentUsageTarget): AgentProviderUsageOwner {
  return {
    name: displayName(target),
    icon: target.icon,
    template: target.template,
    roleLabel: roleLabel(target.role),
    showIcon: Boolean(target.providerId),
  }
}

function cardState(target: SuperAgentUsageTarget): AgentProviderUsageState {
  if (!target.supportsUsage || !target.providerId) {
    return { items: null, loading: false, error: null }
  }
  return stateOf(target.providerId)
}
</script>

<template>
  <div v-if="touch" class="flex flex-col">
    <button
      type="button"
      data-agent-view-usage
      :aria-expanded="open"
      :aria-controls="panelId"
      class="flex min-h-11 w-full cursor-pointer items-center gap-3 px-1 py-2 text-left text-sm"
      @click="emit('update:open', !open)"
    >
      <span class="shrink-0">{{ t("composer.viewUsage") }}</span>
      <span data-agent-usage-summary class="ml-auto min-w-0 truncate text-ui-text-muted">{{ targetSummary }}</span>
      <LoaderCircle v-if="anyLoading" :size="14" class="shrink-0 animate-spin text-ui-text-muted" aria-hidden="true" />
      <ChevronDown :size="15" class="shrink-0 text-ui-text-muted ui-motion" :class="open && 'rotate-180'" aria-hidden="true" />
    </button>
    <ol v-if="open" :id="panelId" data-agent-usage-menu role="list" :aria-label="t('composer.viewUsage')" class="m-0 flex list-none flex-col gap-3 px-1 pb-2 pt-2">
      <li v-for="(target, index) in targets" :key="target.role" :class="index > 0 && 'border-t border-ui-border pt-3'">
        <AgentProviderUsageBody
          :provider-id="target.providerId"
          :role="target.role"
          :items="cardState(target).items"
          :loading="cardState(target).loading"
          :error="cardState(target).error"
          :owner="ownerOf(target)"
          unified-unavailable
          touch
        />
      </li>
    </ol>
  </div>
  <DropdownMenuSub v-else :open="open" @update:open="emit('update:open', $event)">
    <DropdownMenuSubTrigger as="button" type="button" data-agent-view-usage class="ui-menu-item gap-3 focus:outline-none" :class="open && 'bg-ui-hover'">
      <span class="shrink-0">{{ t("composer.viewUsage") }}</span>
      <span data-agent-usage-summary class="ml-auto truncate text-ui-text-muted">{{ targetSummary }}</span>
      <LoaderCircle v-if="anyLoading" :size="13" class="shrink-0 animate-spin text-ui-text-muted" aria-hidden="true" />
      <ChevronRight :size="14" class="shrink-0 text-ui-text-faint" aria-hidden="true" />
    </DropdownMenuSubTrigger>
    <DropdownMenuPortal>
      <DropdownMenuSubContent :as="SpringSurface" data-agent-usage-menu :aria-label="t('composer.viewUsage')" :side-offset="4" :collision-padding="8" class="ui-menu z-50 flex max-h-[min(22rem,var(--reka-popper-available-height))] w-72 max-w-[calc(100vw-16px)] flex-col overflow-hidden p-0">
        <UiScrollArea :focusable="false" fade-size="sm" class="min-h-0 flex-auto" content-class="p-3">
          <ol role="list" class="m-0 flex list-none flex-col gap-3 p-0">
            <li v-for="(target, index) in targets" :key="target.role" :class="index > 0 && 'border-t border-ui-border pt-3'">
              <AgentProviderUsageBody
                :provider-id="target.providerId"
                :role="target.role"
                :items="cardState(target).items"
                :loading="cardState(target).loading"
                :error="cardState(target).error"
                :owner="ownerOf(target)"
                unified-unavailable
                in-menu
              />
            </li>
          </ol>
        </UiScrollArea>
      </DropdownMenuSubContent>
    </DropdownMenuPortal>
  </DropdownMenuSub>
</template>
