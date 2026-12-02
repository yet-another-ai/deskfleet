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

const platformClient = usePlatformClient()
const { t } = useI18n()
const fleet = useFleetStore()
const account = useAccountSession()
const machines = computed(() => account?.machines.value ?? fleet.machines)
const machine = computed(() => machines.value.find(value => value.id === fleet.targetId))
const available = computed(() => !!machine.value?.online)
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
  <div class="mb-6">
    <h1 id="session-defaults-page-heading" class="ui-page-title">{{ t("sessionDefaults.title") }}</h1>
    <p class="m-0 mt-1.5 text-sm text-ui-text-muted">{{ t("sessionDefaults.description") }}</p>
  </div>
  <MachineTabs :label="t('providers.machines')" class="mb-5" />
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
</template>
