<script setup lang="ts">
import { ChevronDown } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { isValidAccentSlot, type SuperTicket } from "@deskfleet/protocol/super-agent"
import "../../styles/sa-ticket-accents.css"

const props = defineProps<{
  tickets: readonly SuperTicket[]
  expanded: boolean
  controlsId?: string
  fallbackLabel?: string
  touch?: boolean
}>()
const emit = defineEmits<{ toggle: [] }>()
const { t } = useI18n()

function accentSlotOf(ticket?: SuperTicket): number | undefined {
  return ticket && isValidAccentSlot(ticket.accentSlot) ? ticket.accentSlot : undefined
}

const singleAccentSlot = computed(() =>
  props.tickets.length === 1 ? accentSlotOf(props.tickets[0]) : undefined,
)
</script>

<template>
  <button
    type="button"
    data-execution-toggle
    :data-sa-accent-slot="singleAccentSlot"
    :class="[
      touch && 'min-h-11',
      tickets.length > 1
        ? 'flex-wrap gap-x-1 gap-y-0.5 text-ui-text-muted'
        : singleAccentSlot !== undefined
          ? 'gap-0.5 sa-ticket-accent sa-ticket-label'
          : 'gap-0.5 text-ui-accent',
    ]"
    class="inline-flex min-w-0 max-w-full cursor-pointer items-center text-left hover:underline [@media(pointer:coarse)]:min-h-11"
    :aria-expanded="expanded"
    :aria-controls="expanded ? controlsId : undefined"
    @click="emit('toggle')"
  >
    <template v-if="tickets.length > 1">
      <template v-for="(linked, idx) in tickets" :key="linked.id">
        <span v-if="idx > 0" aria-hidden="true" class="text-ui-text-faint">/</span>
        <span
          data-sa-ticket-label
          :data-sa-ticket-id="linked.id"
          :data-sa-accent-slot="accentSlotOf(linked)"
          :title="linked.title"
          class="min-w-0 max-w-[11rem] truncate"
          :class="accentSlotOf(linked) !== undefined ? 'sa-ticket-accent sa-ticket-label' : 'text-ui-accent'"
        >{{ linked.title }}</span>
      </template>
    </template>
    <span
      v-else-if="tickets.length === 1"
      data-sa-ticket-label
      :data-sa-ticket-id="tickets[0]!.id"
      :data-sa-accent-slot="singleAccentSlot"
      :title="tickets[0]!.title"
      class="min-w-0 max-w-[16rem] truncate"
    >{{ tickets[0]!.title || t('superAgent.ticketDetails') }}</span>
    <template v-else>{{ fallbackLabel ?? t('superAgent.ticketDetails') }}</template>
    <ChevronDown :size="12" class="shrink-0 ui-motion" :class="expanded && 'rotate-180'" aria-hidden="true" />
  </button>
</template>
