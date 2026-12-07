<script setup lang="ts">
import { ChevronRight } from "@lucide/vue"
import { computed, useId } from "vue"
import { useI18n } from "vue-i18n"
import { isValidAccentSlot, type SuperTicket } from "@deskfleet/protocol/super-agent"
import "../../styles/sa-ticket-accents.css"

const props = defineProps<{
  segmentId: string
  tickets: readonly SuperTicket[]
  messageCount: number
  expanded: boolean
  touch?: boolean
}>()

const emit = defineEmits<{ toggle: [segmentId: string] }>()
const { t } = useI18n()
const panelId = `sa-archived-panel-${useId()}`

function accentSlotOf(ticket?: SuperTicket): number | undefined {
  return ticket && isValidAccentSlot(ticket.accentSlot) ? ticket.accentSlot : undefined
}

function ticketLabel(ticket: SuperTicket): string {
  const title = ticket.title.trim()
  return title || t("superAgent.archivedFold.untitled")
}

const singleAccentSlot = computed(() =>
  props.tickets.length === 1 ? accentSlotOf(props.tickets[0]) : undefined,
)

const fullTitle = computed(() => props.tickets.map(ticketLabel).join(" / "))
</script>

<template>
  <li
    :data-archived-segment="segmentId"
    :data-archived-expanded="expanded ? 'true' : 'false'"
    :data-archived-ticket-ids="tickets.map(ticket => ticket.id).join(',')"
    :data-sa-accent-slot="singleAccentSlot"
    :class="singleAccentSlot !== undefined && 'sa-ticket-accent'"
    class="sa-archived-segment @container min-w-0"
  >
    <button
      type="button"
      data-archived-segment-toggle
      :aria-expanded="expanded"
      :aria-controls="expanded ? panelId : undefined"
      :title="fullTitle"
      :class="[
        'group/arch flex min-h-8 w-full min-w-0 cursor-pointer items-center justify-start gap-3 rounded-md border-0 bg-transparent px-0.5 py-1 text-left text-[0.8125rem] leading-[1.35] text-ui-text-muted ui-motion hover:bg-transparent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sa-arch-focus)] @max-[22rem]:gap-1.5 @max-[22rem]:px-0 @max-[22rem]:py-1 @max-[22rem]:text-[0.75rem] pointer-coarse:min-h-11 pointer-coarse:py-2 forced-colors:bg-transparent forced-colors:[color:ButtonText]',
        expanded && 'border-0 bg-transparent',
        touch && 'min-h-11 py-2',
      ]"
      @click="emit('toggle', segmentId)"
    >
      <span class="sa-archived-meta flex min-w-0 shrink flex-initial items-center gap-1.5 @max-[22rem]:gap-1">
        <ChevronRight
          :size="14"
          aria-hidden="true"
          class="shrink-0 text-ui-text-muted ui-motion group-hover/arch:text-ui-text forced-colors:[color:ButtonText]"
          :class="expanded && 'rotate-90'"
        />
        <span data-archived-segment-badge class="shrink-0 whitespace-nowrap">{{ t("superAgent.archivedFold.badge") }}</span>
        <span aria-hidden="true" class="shrink-0 text-ui-text-faint">·</span>
        <span data-archived-segment-title class="min-w-0 truncate">
          <template v-for="(ticket, idx) in tickets" :key="ticket.id">
            <span v-if="idx > 0" aria-hidden="true" class="text-ui-text-faint"> / </span>
            <span
              data-archived-ticket-name
              :data-sa-ticket-id="ticket.id"
              :data-sa-accent-slot="accentSlotOf(ticket)"
              :class="[
                'font-medium text-[color-mix(in_oklab,var(--ui-color-text-muted)_72%,var(--sa-accent-text,var(--ui-color-text-muted))_28%)] forced-colors:[color:ButtonText]',
                accentSlotOf(ticket) !== undefined && 'sa-ticket-accent',
              ]"
            >{{ ticketLabel(ticket) }}</span>
          </template>
        </span>
        <span aria-hidden="true" class="shrink-0 text-ui-text-faint">·</span>
        <span data-archived-segment-count class="shrink-0 whitespace-nowrap">
          {{ t("superAgent.archivedFold.messageCount", { count: messageCount }, messageCount) }}
        </span>
      </span>
      <span aria-hidden="true" class="h-px min-w-4 flex-auto bg-[var(--sa-arch-border)]" />
      <span data-archived-segment-action class="shrink-0 font-medium whitespace-nowrap text-ui-text-muted underline-offset-2 group-hover/arch:text-ui-text group-hover/arch:underline group-focus-visible/arch:text-ui-text forced-colors:[color:ButtonText]">
        {{ t(expanded ? "superAgent.archivedFold.collapse" : "superAgent.archivedFold.expand") }}
      </span>
    </button>
    <ol
      v-if="expanded"
      :id="panelId"
      data-archived-segment-content
      role="list"
      class="sa-archived-content mt-3 ml-2.5 flex flex-col gap-6 border-l-2 border-[var(--sa-arch-rail)] pl-3.5 text-[var(--sa-arch-body)] forced-colors:[border-left-color:CanvasText] forced-colors:[color:CanvasText]"
    >
      <slot />
    </ol>
  </li>
</template>

<style scoped>
.sa-archived-segment {
  /* Derive muted archived tones from untouched theme tokens (no container opacity, no CSS var cycle). */
  --sa-arch-body: color-mix(in oklab, var(--ui-color-text) 74%, var(--ui-color-canvas) 26%);
  --sa-arch-meta: color-mix(in oklab, var(--ui-color-text-muted) 88%, var(--ui-color-canvas) 12%);
  --sa-arch-faint: color-mix(in oklab, var(--ui-color-text-faint) 76%, var(--ui-color-canvas) 24%);
  --sa-arch-link: color-mix(in oklab, var(--ui-color-accent) 56%, var(--ui-color-text-muted) 44%);
  --sa-arch-link-hover: color-mix(in oklab, var(--ui-color-accent) 78%, var(--ui-color-text) 22%);
  --sa-arch-bubble-bg: color-mix(in oklab, var(--ui-color-text) 3.5%, var(--ui-color-canvas) 96.5%);
  --sa-arch-surface: color-mix(in oklab, var(--ui-color-surface) 45%, var(--ui-color-canvas) 55%);
  --sa-arch-badge: color-mix(in oklab, var(--ui-color-text) 4%, var(--ui-color-canvas) 96%);
  --sa-arch-border: color-mix(in oklab, var(--ui-color-border) 58%, var(--ui-color-canvas) 42%);
  --sa-arch-rail: color-mix(in oklab, var(--ui-color-border-strong) 50%, var(--ui-color-canvas) 50%);
  --sa-arch-icon: color-mix(in oklab, var(--ui-color-text-muted) 56%, var(--ui-color-canvas) 44%);
  --sa-arch-avatar-bg: color-mix(in oklab, var(--ui-color-text-muted) 15%, var(--ui-color-canvas) 85%);
  --sa-arch-avatar-text: var(--sa-arch-meta);
  --sa-arch-hover-text: var(--ui-color-text);
  --sa-arch-focus: var(--ui-color-focus);
}

/* Expanded archived history stays secondary without setting opacity on the container. */
.sa-archived-content {
  --ui-color-text: var(--sa-arch-body);
  --ui-color-text-muted: var(--sa-arch-meta);
  --ui-color-text-faint: var(--sa-arch-faint);
  --ui-color-accent: var(--sa-arch-link);
  --ui-color-surface: var(--sa-arch-surface);
  --ui-color-badge: var(--sa-arch-badge);
  --ui-color-border: var(--sa-arch-border);
  --ui-color-border-strong: var(--sa-arch-border);
  --ui-color-avatar: var(--sa-arch-avatar-bg);
  --ui-color-avatar-text: var(--sa-arch-avatar-text);
}

/* Prevent the segment wrapper's ticket accent variables from leaking into unattributed nested content. */
.sa-archived-content > :deep(*) {
  --sa-accent-text: initial;
  --sa-accent-rail: initial;
}

/* Soften bubbles, speaker metadata, icons, and nested ticket chrome more than body prose. */
.sa-archived-content :deep([data-user-message-bubble]) {
  background-color: var(--sa-arch-bubble-bg);
}

.sa-archived-content :deep([data-user-message-meta]) {
  color: var(--sa-arch-meta);
}

.sa-archived-content :deep([data-user-message-meta] .text-ui-text) {
  color: var(--sa-arch-meta);
}

.sa-archived-content :deep([data-user-message-meta] svg:not(.text-ui-warning)) {
  color: var(--sa-arch-icon);
}

.sa-archived-content :deep([data-execution-toggle] svg),
.sa-archived-content :deep(.ui-button-ghost svg) {
  color: var(--sa-arch-icon);
}

.sa-archived-content :deep(.sa-ticket-label) {
  color: color-mix(in oklab, var(--sa-arch-meta) 72%, var(--sa-accent-text, var(--sa-arch-meta)) 28%);
}

.sa-archived-content :deep(.sa-ticket-dot) {
  color: color-mix(in oklab, var(--sa-arch-rail) 62%, var(--sa-accent-text, var(--sa-arch-rail)) 38%);
}

.sa-archived-content :deep(.sa-ticket-rail) {
  border-left-color: color-mix(in oklab, var(--sa-arch-rail) 74%, var(--sa-accent-rail, var(--sa-arch-rail)) 26%);
}

/* Preserve visible link underlines and crisp keyboard focus rings; hover only emphasizes the active control. */
.sa-archived-content :deep(a) {
  color: var(--sa-arch-link);
  text-decoration: underline;
  text-decoration-color: color-mix(in oklab, currentColor 65%, transparent);
  text-underline-offset: 2px;
}

@media (hover: hover) {
  .sa-archived-content :deep(a:hover) {
    color: var(--sa-arch-link-hover);
    text-decoration-color: currentColor;
  }

  .sa-archived-content :deep([data-execution-toggle]:hover) {
    color: var(--sa-arch-hover-text);
  }

  .sa-archived-content :deep([data-execution-toggle]:hover svg),
  .sa-archived-content :deep(.ui-button-ghost:hover svg) {
    color: var(--sa-arch-hover-text);
  }
}

.sa-archived-content :deep(:focus-visible) {
  outline: 2px solid var(--sa-arch-focus);
  outline-offset: 2px;
}

@media (forced-colors: active) {
  .sa-archived-content :deep(a) {
    color: LinkText;
  }
}
</style>
