<script setup lang="ts">
import { Bot } from "@lucide/vue"
import { watchImmediate } from "@vueuse/core"
import { computed, onBeforeUnmount, ref } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink } from "vue-router"
import type { ProviderSnapshot } from "@deskfleet/protocol/provider"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import MachineTabs from "../account/MachineTabs.vue"
import UiButton from "../common/UiButton.vue"
import NewSessionDefaultsSettings from "./NewSessionDefaultsSettings.vue"

const props = defineProps<{
  embedded?: boolean
}>()

const platformClient = usePlatformClient()
const { t } = useI18n()
const fleet = useFleetStore()
const account = useAccountSession()
const machines = computed(() => account?.machines.value ?? fleet.machines)
const machine = computed(() => machines.value.find(value => value.id === fleet.targetId))
const available = computed(() => !!machine.value?.online)
const showMachineTabs = computed(() => !props.embedded || machines.value.length > 1 || (Boolean(account) && machines.value.length > 0))
const headingId = computed(() => props.embedded ? "session-defaults-section-heading" : "session-defaults-page-heading")
const snapshot = ref<ProviderSnapshot | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
let revision = 0

async function refresh(): Promise<void> {
  const request = ++revision
  if (!available.value) { snapshot.value = null; error.value = null; loading.value = false; return }
  loading.value = true
  error.value = null
  try {
    const value = await platformClient.providers.list()
    if (request === revision) snapshot.value = value
  } catch (reason) {
    if (request === revision) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (request === revision) loading.value = false
  }
}

watchImmediate([() => machine.value?.id, () => account?.teamId.value, available], () => {
  void refresh()
})
const unsubscribe = platformClient.providers.onChanged(() => { void refresh() })
onBeforeUnmount(() => { revision++; unsubscribe() })
</script>

<template>
  <div :class="embedded ? 'mt-6' : ''" :data-super-agent-session-defaults="embedded ? '' : undefined">
    <div :class="embedded ? 'mb-3' : 'mb-6'">
      <h3 v-if="embedded" :id="headingId" class="m-0 text-sm font-semibold text-ui-text">{{ t("sessionDefaults.title") }}</h3>
      <h1 v-else :id="headingId" class="ui-page-title">{{ t("sessionDefaults.title") }}</h1>
      <p class="m-0" :class="embedded ? 'mt-1 text-[13px] text-ui-text-muted' : 'mt-1.5 text-sm text-ui-text-muted'">{{ t("sessionDefaults.description") }}</p>
    </div>
    <MachineTabs v-if="showMachineTabs" :label="t('providers.machines')" :class="embedded ? 'mb-4' : 'mb-5'" />
    <p v-if="!available" role="status" class="m-0 py-6 text-sm text-ui-text-muted">{{ t("providers.offline") }}</p>
    <div v-else>
      <div v-if="error" class="mb-4 flex items-center justify-between gap-4">
        <p role="alert" class="m-0 text-sm text-ui-danger">{{ error }}</p>
        <UiButton type="button" class="shrink-0" :disabled="loading" @click="refresh">{{ t("folderPicker.retry") }}</UiButton>
      </div>
      <p v-if="loading && !snapshot" role="status" class="m-0 py-6 text-sm text-ui-text-muted">{{ t("providers.loading") }}</p>
      <template v-if="snapshot">
        <NewSessionDefaultsSettings
          v-if="snapshot.providers.length"
          :providers="snapshot.providers"
          :machine-id="machine?.id"
          :disabled="!available"
          hide-header
          :heading-id="headingId"
        />
        <div v-else class="ui-empty gap-2 py-12">
          <Bot :size="28" :stroke-width="1.5" class="mb-1 text-ui-text-muted" aria-hidden="true" />
          <p class="m-0 text-sm font-medium">{{ t("providers.empty") }}</p>
          <p class="m-0 max-w-sm text-[13px] text-ui-text-muted">
            {{ t("providers.emptyDescription") }}
            <RouterLink :to="{ name: 'settings-agents' }" class="text-ui-accent hover:underline">{{ t("providers.manage") }}</RouterLink>
          </p>
        </div>
      </template>
    </div>
  </div>
</template>
