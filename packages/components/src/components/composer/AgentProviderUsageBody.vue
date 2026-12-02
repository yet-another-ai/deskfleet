<script setup lang="ts">
import { vSpring } from "../../directives/spring.ts"
import { LoaderCircle } from "@lucide/vue"
import { DropdownMenuItem } from "reka-ui"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentQuotaItem } from "@deskfleet/client/agent-configuration"
import { intlLocale, type AppLocale } from "@deskfleet/client/i18n"
import type { AgentProviderTemplateId } from "@deskfleet/protocol/provider"
import type { SuperAgentUsageRole } from "../../services/super-agent-usage.ts"
import ProviderIcon from "../common/ProviderIcon.vue"

export interface AgentProviderUsageOwner {
  name: string
  icon?: string
  template?: AgentProviderTemplateId
  roleLabel?: string
  showIcon?: boolean
}

const props = defineProps<{
  providerId?: string
  role?: SuperAgentUsageRole
  items: readonly AgentQuotaItem[] | null
  loading: boolean
  error: string | null
  owner?: AgentProviderUsageOwner
  /** When true, failed reads display the unified empty/unavailable message instead of an error alert. */
  unifiedUnavailable?: boolean
  inMenu?: boolean
  touch?: boolean
}>()
const emit = defineEmits<{ reload: [] }>()
const { t, locale } = useI18n()

const percentFormat = computed(() => new Intl.NumberFormat(intlLocale(locale.value as AppLocale), { style: "percent", maximumFractionDigits: 0 }))
const resetFormat = computed(() => new Intl.DateTimeFormat(intlLocale(locale.value as AppLocale), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))

function formatReset(value?: string): string | undefined {
  if (!value) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? t("composer.usageResetsAt", { time: resetFormat.value.format(parsed) }) : undefined
}

const groups = computed(() => {
  const result: { name?: string; items: (AgentQuotaItem & { resetText?: string })[] }[] = []
  for (const item of props.items ?? []) {
    if (typeof item.remaining !== "number" || !Number.isFinite(item.remaining)) continue
    const entry = { ...item, resetText: formatReset(item.resetsAt) }
    const last = result.at(-1)
    if (last && last.name === item.group) last.items.push(entry)
    else result.push({ name: item.group, items: [entry] })
  }
  return result
})

function meterTone(remaining: number): string {
  if (remaining <= 0.05) return "bg-ui-danger"
  if (remaining <= 0.2) return "bg-ui-warning"
  return "bg-ui-accent"
}

function progressLabel(label: string): string {
  if (!props.owner) return label
  return props.owner.roleLabel
    ? `${props.owner.roleLabel} · ${props.owner.name} · ${label}`
    : `${props.owner.name} · ${label}`
}
</script>

<template>
  <div :data-agent-usage-provider="providerId || undefined" :data-agent-usage-role="role" class="flex flex-col gap-2.5">
    <div v-if="owner" data-agent-usage-owner class="flex items-center gap-1.5 text-xs font-medium text-ui-text">
      <span v-if="owner.roleLabel" data-agent-usage-attribution class="shrink-0 text-[11px] font-medium text-ui-text-muted">{{ owner.roleLabel }}</span>
      <span v-if="owner.roleLabel" aria-hidden="true" class="shrink-0 text-ui-text-faint"> · </span>
      <ProviderIcon v-if="owner.showIcon !== false" :icon="owner.icon" :template="owner.template" :size="14" class="shrink-0 text-ui-text-muted" />
      <span class="min-w-0 truncate" :title="owner.name">{{ owner.name }}</span>
    </div>
    <p v-if="loading && !items?.length" role="status" class="m-0 flex items-center gap-1.5 text-xs text-ui-text-muted">
      <LoaderCircle :size="13" class="shrink-0 animate-spin" aria-hidden="true" />{{ t("composer.loading") }}
    </p>
    <div v-else-if="error && !unifiedUnavailable" class="text-xs">
      <p role="alert" class="m-0 break-words text-ui-danger">{{ error }}</p>
      <DropdownMenuItem v-if="inMenu" as="button" type="button" data-agent-usage-reload class="ui-menu-item -mx-2 mt-2" @select.prevent="emit('reload')">
        {{ t("composer.reloadConfiguration") }}<span v-if="owner" class="sr-only"> · {{ owner.name }}</span>
      </DropdownMenuItem>
      <button v-else type="button" data-agent-usage-reload class="ui-text-button mt-1 text-xs text-ui-accent" :class="touch && 'min-h-11'" @click="emit('reload')">
        {{ t("composer.reloadConfiguration") }}<span v-if="owner" class="sr-only"> · {{ owner.name }}</span>
      </button>
    </div>
    <p v-else-if="error || !groups.length" data-agent-usage-empty class="m-0 text-xs text-ui-text-muted">{{ t("composer.usageEmpty") }}</p>
    <div v-else class="flex flex-col gap-3">
      <div v-for="(group, groupIndex) in groups" :key="group.name ?? groupIndex" class="flex flex-col gap-2.5">
        <div v-if="group.name" class="text-xs font-medium text-ui-text-muted">{{ group.name }}</div>
        <div v-for="item in group.items" :key="item.id" data-agent-quota-item :data-quota-id="item.id" class="flex flex-col gap-1">
          <div class="flex items-baseline justify-between gap-3 text-xs">
            <span class="truncate">{{ item.label }}</span>
            <span class="shrink-0 tabular-nums text-ui-text-muted">{{ percentFormat.format(item.remaining) }}</span>
          </div>
          <div role="progressbar" :aria-label="progressLabel(item.label)" :aria-valuemin="0" :aria-valuemax="100" :aria-valuenow="Math.round(item.remaining * 100)" class="ui-meter">
            <div class="ui-meter-fill" :class="meterTone(item.remaining)" v-spring.enter="{ width: `${item.remaining * 100}%` }" />
          </div>
          <span v-if="item.resetText" class="text-[11px] text-ui-text-faint">{{ item.resetText }}</span>
        </div>
      </div>
    </div>
  </div>
</template>
