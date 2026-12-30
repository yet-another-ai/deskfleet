<script setup lang="ts">
import { vSpringEnter } from "../../directives/spring.ts"
import { CircleAlert, ChevronRight, Copy, X } from "@lucide/vue"
import { computed, ref } from "vue"
import { useI18n } from "vue-i18n"
import type { RelayDeniedReason } from "@deskfleet/client/relay"
import { useAccountSession } from "../../composables/account-session-context.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { errorPresentation } from "../../services/error-presentation.ts"
import UiButton from "./UiButton.vue"
import UiScrollArea from "./UiScrollArea.vue"

const props = defineProps<{ error?: unknown; title?: string; description?: string; relayDeniedReason?: RelayDeniedReason; detailsOpen?: boolean; dismissible?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const account = useAccountSession()
const client = usePlatformClient()
const presentation = computed(() => errorPresentation(props.error, props.relayDeniedReason))
const relay = computed(() => ["free_plan", "turn_quota_exhausted", "metering_unavailable"].includes(presentation.value.kind))
const showBilling = computed(() => presentation.value.billing && !!account && !client.mobile)
const title = computed(() => (!relay.value && props.title) || t(`errors.${presentation.value.kind}.title`))
const description = computed(() => {
  if (!relay.value && props.description !== undefined) return props.description
  if (client.mobile && presentation.value.billing) return t(`errors.${presentation.value.kind}.mobileDescription`)
  return t(`errors.${presentation.value.kind}.description`)
})
const detail = computed(() => presentation.value.detail !== title.value && presentation.value.detail !== description.value ? presentation.value.detail : undefined)
const copied = ref(false)
let copiedReset: ReturnType<typeof setTimeout> | undefined
async function copyDetail(): Promise<void> {
  if (!detail.value) return
  try {
    await navigator.clipboard.writeText(detail.value)
    copied.value = true
    if (copiedReset) clearTimeout(copiedReset)
    copiedReset = setTimeout(() => { copied.value = false }, 1500)
  } catch {
    copied.value = false
  }
}
</script>

<template>
  <div v-spring-enter role="alert" class="ui-rise-in min-w-0 select-text squircle-xl border border-ui-danger/25 bg-ui-danger/5 p-3 text-left" data-error-notice>
    <div class="flex items-start gap-2.5">
      <CircleAlert :size="17" :stroke-width="1.75" class="mt-0.5 shrink-0 text-ui-danger" aria-hidden="true" />
      <div class="min-w-0 flex-1">
        <p class="m-0 break-words text-[13px] font-medium text-ui-text">{{ title }}</p>
        <p v-if="description" class="m-0 mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ui-text-muted">{{ description }}</p>
        <div v-if="showBilling || $slots.default" class="mt-3 flex flex-wrap items-center gap-2">
          <UiButton v-if="showBilling" size="sm" @click="account!.openSettings('plans')">{{ t("errors.viewBilling") }}</UiButton>
          <slot />
        </div>
        <details v-if="detail" :key="detail" :open="detailsOpen || undefined" class="group mt-3 text-xs text-ui-text-muted">
          <summary class="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm outline-offset-2 ui-motion hover:text-ui-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-ui-accent">
            <ChevronRight :size="13" class="shrink-0 ui-motion duration-[var(--ui-duration-base)] group-open:rotate-90" aria-hidden="true" />{{ t("errors.details") }}
          </summary>
          <div class="mt-2 flex items-start gap-1">
            <UiScrollArea orientation="both" fade-size="sm" class="max-h-48 min-w-0 flex-1 rounded-md bg-ui-canvas/70">
              <pre class="m-0 select-text whitespace-pre-wrap break-words p-2 font-mono text-[11px] leading-relaxed" style="overflow-wrap: anywhere">{{ detail }}</pre>
            </UiScrollArea>
            <UiButton variant="ghost" size="icon" class="shrink-0" :label="copied ? t('common.copied') : t('common.copy')" data-error-notice-copy @click="copyDetail">
              <Copy :size="14" :stroke-width="1.75" aria-hidden="true" />
            </UiButton>
          </div>
        </details>
      </div>
      <button
        v-if="dismissible"
        type="button"
        data-error-notice-close
        class="-mr-1 -mt-1 inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-ui-text-muted outline-offset-2 ui-motion hover:bg-ui-hover hover:text-ui-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-ui-accent"
        :aria-label="t('common.close')"
        @click="emit('close')"
      >
        <X :size="14" :stroke-width="2" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>
