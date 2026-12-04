<script setup lang="ts">
import { Bot, Check, FolderOpen, LoaderCircle, Send } from "@lucide/vue"
import { useStorage } from "@vueuse/core"
import { storeToRefs } from "pinia"
import { computed, ref } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink } from "vue-router"
import WorkspaceCreateDialog from "../catalog/WorkspaceCreateDialog.vue"
import UiButton from "../common/UiButton.vue"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import SessionWelcome from "./SessionWelcome.vue"

const props = defineProps<{ draftKey: string; creating?: boolean }>()
const emit = defineEmits<{ suggest: [] }>()

const { t } = useI18n()
const account = useAccountSession()
const fleet = useFleetStore()
const agents = useAgentSessionsStore()
const providers = useProvidersStore()
const { newSessionTarget } = storeToRefs(fleet)
const choosingProjectFolder = ref(false)
const skippedGuides = useStorage<string[]>("deskfleet.skipped-first-task-guides", [], undefined, { writeDefaults: false })
const guideScope = computed(() => JSON.stringify([account?.account.value.serverUrl, account?.account.value.user?.id, account?.teamId.value, fleet.targetId]))
const step = computed(() => {
  const target = newSessionTarget.value
  // A synchronized catalog may not include a complete Session inventory yet.
  if (!target?.machine.online || !fleet.catalogReady || fleet.catalog?.sessionIds?.length !== 0
    || Object.keys(agents.sessions).length > 0 || skippedGuides.value.includes(guideScope.value)) return
  if (!target.workspace) return "workspace"
  if (!providers.ready || !providers.selectedId) return "agent"
  return "task"
})
const steps = ["workspace", "agent", "task"] as const
const icons = { workspace: FolderOpen, agent: Bot, task: Send }

const canSuggestTask = computed(() =>
  !(agents.drafts[props.draftKey] ?? "").trim()
  && !(agents.draftAttachments[props.draftKey]?.length)
  && !(agents.draftMentions[props.draftKey]?.length),
)
function suggestTask(): void {
  if (step.value !== "task" || !canSuggestTask.value) return
  agents.drafts[props.draftKey] = t("firstTask.task.prompt")
  emit("suggest")
}
function skipGuide(): void {
  if (step.value) skippedGuides.value = [...skippedGuides.value, guideScope.value]
}

defineExpose({ guided: computed(() => step.value === "task") })
</script>

<template>
  <SessionWelcome :heading="t(step ? 'firstTask.heading' : 'newSession.heading')">
    <div v-if="step" class="ui-card w-full max-w-xl border border-ui-border bg-ui-surface p-4 sm:p-5">
      <ol class="m-0 flex list-none flex-wrap gap-x-5 gap-y-2 p-0 text-xs" :aria-label="t('firstTask.progress')">
        <li v-for="(item, index) in steps" :key="item" class="flex items-center gap-1.5" :aria-current="step === item ? 'step' : undefined" :class="step === item ? 'font-semibold text-ui-text' : 'text-ui-text-muted'">
          <Check v-if="index < steps.indexOf(step)" :size="14" class="text-ui-accent" aria-hidden="true" />
          <component :is="icons[item]" v-else :size="14" aria-hidden="true" />
          {{ t(`firstTask.steps.${item}`) }}
        </li>
      </ol>
      <div class="mt-4 border-t border-ui-border pt-4">
        <p v-if="step === 'agent' && !providers.ready && !providers.error" role="status" class="m-0 flex items-center gap-2 text-sm text-ui-text-muted">
          <LoaderCircle :size="15" class="shrink-0 motion-safe:animate-spin" aria-hidden="true" />{{ t('firstTask.agent.checking') }}
        </p>
        <template v-else>
          <h2 class="m-0 text-sm font-semibold">{{ t(`firstTask.${step}.title`) }}</h2>
          <p class="m-0 mt-1.5 text-sm leading-relaxed text-ui-text-muted">
            {{ t(step === 'workspace' && newSessionTarget?.machine.workspaces.length ? 'firstTask.workspace.existing' : `firstTask.${step}.description`) }}
          </p>
          <div class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
            <UiButton v-if="step === 'workspace' && !newSessionTarget?.machine.workspaces.length" type="button" variant="primary" @click="choosingProjectFolder = true">{{ t('firstTask.workspace.choose') }}</UiButton>
            <RouterLink v-else-if="step === 'agent'" :to="{ name: 'settings-agents' }" class="ui-button-primary h-8 px-3 no-underline">{{ t('firstTask.agent.setup') }}</RouterLink>
            <UiButton v-else-if="step === 'task' && canSuggestTask" type="button" @click="suggestTask">{{ t('firstTask.task.suggest') }}</UiButton>
            <UiButton type="button" variant="ghost" size="sm" @click="skipGuide">{{ t('firstTask.skip') }}</UiButton>
          </div>
        </template>
      </div>
    </div>
    <p v-if="!newSessionTarget" class="m-0 text-ui-text-muted">{{ t("newSession.noTarget") }}</p>
    <p v-if="creating" role="status" class="text-sm text-ui-text-muted">{{ t("agent.creating") }}</p>
    <p v-if="!step && newSessionTarget?.machine.online && providers.ready && !providers.providers.length && !providers.error" class="max-w-xl text-center text-sm text-ui-text-muted">{{ t('providers.noneConfigured') }} <RouterLink :to="{ name: 'settings-agents' }" class="text-ui-accent hover:underline">{{ t('providers.manage') }}</RouterLink></p>
  </SessionWelcome>
  <WorkspaceCreateDialog v-if="choosingProjectFolder" @created="choosingProjectFolder = false" @cancel="choosingProjectFolder = false" />
</template>
