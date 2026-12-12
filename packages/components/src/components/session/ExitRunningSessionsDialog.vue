<script setup lang="ts">
import type { ApplicationExitIntent, ApplicationExitPrompt, ExitRunningSession } from "@deskfleet/client/application"
import { computed, ref, useId, watch } from "vue"
import { useI18n } from "vue-i18n"
import ConfirmDialog from "../common/ConfirmDialog.vue"
import ProviderIcon from "../common/ProviderIcon.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import SessionWorkingIndicator from "../sidebar/SessionWorkingIndicator.vue"

const props = defineProps<{
  prompt: ApplicationExitPrompt
  confirm(autoContinue: boolean): Promise<void>
  cancel(): Promise<void>
}>()
const emit = defineEmits<{ openSession: [target: { teamId: string; machineId: string; sessionId: string }] }>()
const { t } = useI18n()
const checkboxId = `${useId()}-auto-continue`
const hasResumable = computed(() => props.prompt.sessions.some(s => s.resumable))
const autoContinue = ref(true)
let settled = false
watch(() => props.prompt, () => { settled = false })

const titles: Record<ApplicationExitIntent, string> = {
  quit: "exitPrompt.quitTitle",
  quitAndUpdate: "exitPrompt.quitAndUpdateTitle",
  restart: "exitPrompt.restartTitle",
}
const confirms: Record<ApplicationExitIntent, string> = {
  quit: "exitPrompt.quitConfirm",
  quitAndUpdate: "exitPrompt.quitAndUpdateConfirm",
  restart: "exitPrompt.restartConfirm",
}
const subtitle = (s: ExitRunningSession) =>
  [s.teamName, s.workspaceName, s.providerName ?? s.provider, s.resumable ? undefined : t("exitPrompt.notResumable")].filter(Boolean).join(" · ")

async function handleConfirm(): Promise<void> {
  settled = true
  await props.confirm(hasResumable.value && autoContinue.value)
}

function selectSession(s: ExitRunningSession): void {
  if (settled) return
  settled = true
  emit("openSession", { teamId: s.teamId, machineId: s.machineId, sessionId: s.sessionId })
  void props.cancel()
}

function handleClose(): void {
  if (!settled) {
    settled = true
    void props.cancel()
  }
}
</script>

<template>
  <ConfirmDialog
    :title="t(titles[prompt.intent])"
    :description="t('exitPrompt.description', { count: prompt.sessions.length })"
    :confirm-label="t(confirms[prompt.intent])"
    :confirm="handleConfirm"
    @close="handleClose"
  >
    <UiScrollArea class="mt-4 max-h-64 rounded-lg border border-ui-border bg-ui-surface-subtle">
      <ul role="list" class="m-0 flex list-none flex-col divide-y divide-ui-border p-0">
        <li v-for="item in prompt.sessions" :key="`${item.teamId}:${item.machineId}:${item.sessionId}`">
          <button
            type="button"
            :data-exit-session="item.sessionId"
            class="flex w-full cursor-pointer items-center gap-2.5 bg-transparent px-3 py-2.5 text-left text-sm text-ui-text transition-colors hover:bg-ui-text/6 focus-visible:bg-ui-text/6 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ui-action"
            @click="selectSession(item)"
          >
            <ProviderIcon :icon="item.providerIcon" :template="item.provider" :size="16" />

            <span class="min-w-0 flex-1">
              <span class="block truncate font-medium">{{ item.title || t("session.label", { id: item.sessionId }) }}</span>
              <span v-if="subtitle(item)" class="block truncate text-xs text-ui-text-muted">{{ subtitle(item) }}</span>
            </span>
            <SessionWorkingIndicator :state="item.activity" />
          </button>
        </li>
      </ul>
    </UiScrollArea>
    <label v-if="hasResumable" :for="checkboxId" class="mt-4 flex cursor-pointer items-center gap-2 text-sm text-ui-text">
      <UiCheckbox :id="checkboxId" v-model="autoContinue" />
      <span>{{ t("exitPrompt.autoContinue") }}</span>
    </label>
  </ConfirmDialog>
</template>
