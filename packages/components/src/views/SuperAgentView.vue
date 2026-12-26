<script setup lang="ts">
import { Archive, ArchiveRestore, NotebookText, Cloud, Cpu, History, Layers3, ListTree, LoaderCircle, Search, Settings2, SquarePen, Trash2, UsersRound } from "@lucide/vue"
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { useRoute, useRouter } from "vue-router"
import ResourcePath from "../components/chrome/ResourcePath.vue"
import ConfirmDialog from "../components/common/ConfirmDialog.vue"
import ErrorNotice from "../components/common/ErrorNotice.vue"
import UiButton from "../components/common/UiButton.vue"
import UiDropdownMenu from "../components/common/UiDropdownMenu.vue"
import { UiMenuItem, UiMenuLabel } from "../components/common/ui-menu.ts"
import SessionComposer from "../components/composer/SessionComposer.vue"
import AgentConversation from "../components/session/AgentConversation.vue"
import AgentNotice from "../components/session/AgentNotice.vue"
import AgentOutline from "../components/session/AgentOutline.vue"
import SessionConversationPane from "../components/session/SessionConversationPane.vue"
import SessionHeader from "../components/session/SessionHeader.vue"
import SessionWelcome from "../components/session/SessionWelcome.vue"
import SuperAgentConclusions from "../components/super-agent/SuperAgentConclusions.vue"
import SuperAgentMemoryDialog from "../components/super-agent/SuperAgentMemoryDialog.vue"
import SuperAgentWork from "../components/super-agent/SuperAgentWork.vue"
import { useSuperAgentConclusions } from "../composables/useSuperAgentConclusions.ts"
import SuperAgentByoaHost from "../components/super-agent/SuperAgentByoaHost.vue"
import SuperAgentConfigDialog from "../components/super-agent/SuperAgentConfigDialog.vue"
import { useAccountSession } from "../composables/account-session-context.ts"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import { superAgentSessionKey, useSuperAgent } from "../composables/useSuperAgent.ts"
import { projectSuperAgentConversation } from "../services/super-agent-conversation.ts"

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const account = useAccountSession()
const platform = usePlatformClient()
const {
  config, loadingConfig, configError, refreshConfig, applyConfig,
  sessions, selected, selectedKey, selectedSession, activeEngine, title, usage, messages, turns, previews, status, pending, draft, attachments,
  loadingList, loadingHistory, sending, canSend, canCancel, cancelling, listError, usageError, readError, sendError, cancelError,
  loadSessions, readHistory, refreshUsage, select, upsertSession, changeSession, send, cancel,
} = useSuperAgent(() => route.query.new === "1" ? null : typeof route.query.session === "string" ? route.query.session : undefined)

const composer = useTemplateRef<InstanceType<typeof SessionComposer>>("composer")
const conversationPane = useTemplateRef<InstanceType<typeof SessionConversationPane>>("conversationPane")
const byoaHost = useTemplateRef<InstanceType<typeof SuperAgentByoaHost>>("byoaHost")
const configOpen = ref(false)
const memoryOpen = ref(false)
watch(() => [account?.teamId.value, account?.account.value.user?.id, account?.account.value.serverUrl, activeEngine.value], () => {
  memoryOpen.value = false
})
const switchingCloud = ref(false)

const transcript = computed(() => messages.value.map(message => message.worker?.turnState
  ? { ...message, text: `${t(`superAgent.work.receipt.${message.worker.turnState}`)}\n\n${message.text}` }
  : message))
const projection = computed(() => projectSuperAgentConversation(transcript.value, pending.value, turns.value, previews.value))
const activity = computed(() => JSON.stringify([status.value, turns.value.at(-1)?.id, turns.value.at(-1)?.state]))
const { conclusions, error: conclusionError, refresh: refreshConclusions } = useSuperAgentConclusions(
  () => account?.teamId.value, () => activeEngine.value === "hosted" ? selected.value : undefined, () => undefined,
  () => activity.value,
)
const readingRevision = computed(() => [projection.value, conclusions.value])
const readingId = computed(() => JSON.stringify(["super-agent", account?.account.value.serverUrl, account?.account.value.user?.id, account?.teamId.value, selectedKey.value]))
const loading = computed(() => loadingList.value || loadingHistory.value || (!selected.value && loadingConfig.value))
const startupStatus = computed(() => {
  if (selectedSession.value?.archived || status.value === "failed" || status.value === "ended") return undefined
  if (pending.value.length) return t("superAgent.queued")
  if (status.value === "working") return t("agent.working")
  return undefined
})
const blocked = computed(() => {
  if (activeEngine.value !== "hosted" || !usage.value || usage.value.admitted) return undefined
  if (!usage.value.runtimeConfigured) return { message: t("superAgent.runtimeOffline"), action: "retry" }
  const allowance = usage.value.includedCredits === undefined ? usage.value.includedTokens : usage.value.includedCredits
  return { message: allowance === 0 ? t("superAgent.noAllowance") : t("superAgent.quotaReached"), action: "billing" }
})
const suggestions = computed(() => [
  { label: t("superAgent.plan"), prompt: t("superAgent.planPrompt"), icon: Layers3 },
  { label: t("superAgent.breakdown"), prompt: t("superAgent.breakdownPrompt"), icon: ListTree },
])

const activeByoaMachineId = computed(() => selectedSession.value?.engine === "byoa"
  ? (selectedSession.value.machineId ?? undefined)
  : config.value?.byoa?.machineId)

const activeByoaMachine = computed(() => activeByoaMachineId.value
  ? account?.machines.value.find(machine => machine.id === activeByoaMachineId.value)
  : undefined)

const canConfigure = computed(() => !!config.value?.canConfigure)
const hasMachines = computed(() => (account?.machines.value.length ?? 0) > 0)
const includeActiveHistory = computed(() => !account?.machine.value)
const sessionActionsDisabled = computed(() => selectedSession.value?.engine === "byoa" && !activeByoaMachine.value?.online)
const canSearch = computed(() => !!selected.value && (activeEngine.value !== "byoa" || (!!account?.teamId.value && !!activeByoaMachine.value)))
function openSearch(): void {
  if (activeEngine.value === "byoa") byoaHost.value?.openSearch()
  else conversationPane.value?.openSearch()
}
const historyGroups = computed(() => {
  const activeItems = includeActiveHistory.value ? sessions.value.filter(item => !item.archived) : []
  const archivedItems = sessions.value.filter(item => item.archived)
  return [
    ...(activeItems.length ? [{ label: t("superAgent.history"), items: activeItems }] : []),
    ...(archivedItems.length ? [{ label: t("archivedSessions.title"), items: archivedItems }] : []),
  ]
})
const sessionAction = shallowRef<"archive" | "restore" | "delete">()
const sessionActionAvailable = computed(() => selectedSession.value && (sessionAction.value === "archive" ? !selectedSession.value.archived : selectedSession.value.archived))
const sessionConfirmation = computed(() => {
  if (!sessionAction.value) return
  const sessionTitle = selectedSession.value?.title || t("superAgent.untitled")
  return { label: t(`agent.${sessionAction.value}`), description: t(`superAgent.${sessionAction.value}Question`, { title: sessionTitle }) }
})
async function confirmSessionChange(): Promise<void> {
  if (sessionActionAvailable.value && selectedSession.value && sessionAction.value) await changeSession(selectedSession.value, sessionAction.value)
}

const headerSegments = computed(() => {
  if (activeEngine.value === "byoa") {
    const machine = selectedSession.value?.machineName ?? activeByoaMachine.value?.name ?? config.value?.byoa?.machineName
    const provider = selectedSession.value?.providerName ?? selectedSession.value?.providerId ?? config.value?.byoa?.providerName ?? config.value?.byoa?.providerId
    const detail = [machine, provider].filter(Boolean).join(" · ")
    return [t("superAgent.title"), detail || t("superAgent.byoaBadge")]
  }
  return [t("superAgent.title")]
})

function newConversation(): void {
  select()
  if (route.name === "super-agent" && (route.query.session || route.query.new)) {
    void router.replace({ name: "super-agent", query: {} })
  }
  void nextTick(() => composer.value?.focus())
}

// Sync sidebar SuperAgentSection clicks (?session=key or ?new=1) with the view's active session.
watch(
  () => [route.name, route.query.session, route.query.new, sessions.value, loadingList.value] as const,
  ([name, sessionParam, newParam, list, loading]) => {
    if (name !== "super-agent" || loading) return
    if (newParam === "1") {
      select()
      void router.replace({ name: "super-agent", query: {} })
      void nextTick(() => composer.value?.focus())
      return
    }
    if (typeof sessionParam === "string" && sessionParam && sessionParam !== selectedKey.value) {
      const matched = list.find(item => superAgentSessionKey(item) === sessionParam || item.sessionId === sessionParam)
      if (matched) select(matched)
    }
  },
  { immediate: true },
)

watch(selectedKey, (key, previous) => {
  sessionAction.value = undefined
  if (route.name !== "super-agent" || route.query.new === "1") return
  const current = typeof route.query.session === "string" ? route.query.session : undefined
  if (!key && previous === current && current) void router.replace({ name: "super-agent", query: {} })
  if (key && key !== current) void router.replace({ name: "super-agent", query: { session: key } })
})
function suggest(prompt: string): void {
  draft.value = prompt
  composer.value?.focus()
}

async function switchToCloud(): Promise<void> {
  const teamId = account?.teamId.value
  if (!teamId || !account || !canConfigure.value || switchingCloud.value) return
  switchingCloud.value = true
  try {
    const updated = await account.central.updateSuperAgentConfig(teamId, { mode: "hosted" })
    applyConfig(updated)
    select()
  } finally {
    switchingCloud.value = false
  }
}
</script>

<template>
  <SessionHeader has-actions :sidebar="!!account?.machine.value">
    <h1 class="inline text-sm font-medium">{{ title || t(selected ? "superAgent.untitled" : "superAgent.new") }}</h1>
    <ResourcePath :segments="headerSegments" />
    <template #actions>
      <div class="app-no-drag flex items-center gap-1">
        <UiButton
          v-if="config"
          variant="ghost"
          size="sm"
          class="min-h-7 gap-1.5 px-2 text-xs text-ui-text-muted"
          data-super-agent-config-trigger
          :title="t('superAgent.configure')"
          :aria-label="t('superAgent.configure')"
          @click="configOpen = true"
        >
          <Cpu v-if="config.mode === 'byoa'" :size="14" class="text-ui-accent" aria-hidden="true" />
          <Cloud v-else :size="14" aria-hidden="true" />
          <span class="hidden max-w-28 truncate sm:inline">{{ config.mode === "byoa" ? (config.byoa?.machineName || t("superAgent.byoaBadge")) : t("superAgent.cloudBadge") }}</span>
          <Settings2 :size="13" aria-hidden="true" />
        </UiButton>
        <UiButton v-if="activeEngine === 'hosted' && account?.teamId.value" variant="ghost" size="icon"
          data-memory-trigger :label="t('superAgent.memory.title')" @click="memoryOpen = true">
          <NotebookText :size="16" aria-hidden="true" />
        </UiButton>
        <UiDropdownMenu v-if="historyGroups.length" :key="selectedKey" :label="t(includeActiveHistory ? 'superAgent.history' : 'archivedSessions.title')" trigger-variant="icon" align="end" menu-class="w-60" scrollable :disabled="sending">
          <template #trigger><History :size="16" aria-hidden="true" /></template>
          <template v-for="group in historyGroups" :key="group.label">
            <UiMenuLabel class="px-2">{{ group.label }}</UiMenuLabel>
            <UiMenuItem v-for="item in group.items" :key="superAgentSessionKey(item)" class="truncate" @select="select(item)">{{ item.title || t("superAgent.untitled") }}</UiMenuItem>
          </template>
        </UiDropdownMenu>
        <UiButton v-if="canSearch" variant="ghost" size="icon" :label="t('agent.contextMenu.search')" data-session-action="search" @click="openSearch"><Search :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        <template v-if="selectedSession?.archived">
          <UiButton variant="ghost" size="icon" :label="t('agent.restore')" :disabled="sessionActionsDisabled" @click="sessionAction = 'restore'"><ArchiveRestore :size="16" aria-hidden="true" /></UiButton>
          <UiButton variant="ghost" size="icon" :label="t('agent.delete')" :disabled="sessionActionsDisabled" @click="sessionAction = 'delete'"><Trash2 :size="16" aria-hidden="true" /></UiButton>
        </template>
        <UiButton v-else-if="selectedSession" variant="ghost" size="icon" :label="t('agent.archive')" :disabled="sessionActionsDisabled || sending" @click="sessionAction = 'archive'"><Archive :size="16" aria-hidden="true" /></UiButton>
        <UiButton v-if="selected" variant="ghost" size="icon" :label="t('superAgent.new')" :disabled="sending" @click="newConversation"><SquarePen :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
      </div>
    </template>
  </SessionHeader>

  <SuperAgentWork
    @follow="prompt => suggest(prompt + draft)"
    v-if="activeEngine === 'hosted' && selected"
    :team-id="account?.teamId.value"
    :session-id="selected"
    :activity="activity"
    :running="status === 'working'"
    :archived="selectedSession?.archived"
  />

  <template v-if="activeEngine === 'byoa'">
    <SuperAgentByoaHost
      v-if="account?.teamId.value && activeByoaMachine"
      ref="byoaHost"
      :key="`${account.teamId.value}:${activeByoaMachine.id}`"
      :team-id="account.teamId.value"
      :machine="activeByoaMachine"
      :session-id="selectedSession?.engine === 'byoa' ? selectedSession.sessionId : undefined"
      :target="config?.byoa ?? null"
      :session-meta="selectedSession?.engine === 'byoa' ? selectedSession : undefined"
      :can-configure="canConfigure"
      :hosted-configured="!!config?.hostedConfigured"
      @session-change="(session, selectIt) => upsertSession(session, selectIt)"
      @open-config="configOpen = true"
      @switch-to-cloud="switchToCloud"
    />
    <div v-else class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6">
      <AgentNotice :text="t(activeByoaMachineId ? 'superAgent.byoaMachineUnavailable' : 'superAgent.byoaNotConfigured')">
        <UiButton v-if="canConfigure" size="sm" @click="configOpen = true">{{ t("superAgent.configure") }}</UiButton>
        <UiButton v-if="canConfigure && config?.hostedConfigured" size="sm" :disabled="switchingCloud" @click="switchToCloud">{{ t("superAgent.switchToCloud") }}</UiButton>
      </AgentNotice>
    </div>
  </template>

  <SessionConversationPane v-else ref="conversationPane" :reading-id="readingId" :loading="loading" :revision="readingRevision" :ready="!!selected" :sidebar="!!account?.machine.value" show-composer :composer-active="!selectedSession?.archived">
    <template #default="{ focusedEntry }">
      <p v-if="loading" class="m-auto flex items-center gap-2 text-sm text-ui-text-muted" role="status"><LoaderCircle :size="16" :stroke-width="2" class="animate-spin" aria-hidden="true" />{{ t('agent.loading') }}</p>
      <AgentConversation v-else-if="projection.length || startupStatus" :session-id="selected" :projection="projection" :turns="turns" :startup-status="startupStatus" :unattributed-user-label="t('superAgent.teamMember')" :locate-entry="focusedEntry" />
      <SessionWelcome v-else-if="!conclusions.length && !listError && !readError && !configError && activeEngine === 'hosted'" :heading="t('superAgent.heading')">
        <p class="m-0 text-center text-sm text-ui-text-muted">{{ t("superAgent.intro") }}</p>
        <div v-if="canSend" class="mt-3 flex flex-wrap justify-center gap-2">
          <UiButton v-for="item in suggestions" :key="item.label" variant="ghost" @click="suggest(item.prompt)">
            <component :is="item.icon" :size="15" class="text-ui-accent" aria-hidden="true" />{{ item.label }}
          </UiButton>
        </div>
      </SessionWelcome>
      <SuperAgentConclusions :conclusions="conclusions" :projection="projection" />
    </template>
    <template #outline="{ activeEntry, locateEntry }">
      <AgentOutline v-if="projection.length" :projection="projection" :active="activeEntry" class="absolute left-1 top-1/2 z-20 max-h-[calc(100%-2rem)] -translate-y-1/2" @select="locateEntry" />
    </template>
    <template #notices>
      <ErrorNotice v-if="conclusionError" :error="conclusionError" :title="t('superAgent.conclusionsError')">
        <UiButton size="sm" @click="refreshConclusions">{{ t("errors.retry") }}</UiButton>
      </ErrorNotice>
      <ErrorNotice v-if="configError" :error="configError" :title="t('superAgent.configError')">
        <UiButton size="sm" @click="refreshConfig()">{{ t("errors.retry") }}</UiButton>
      </ErrorNotice>
      <ErrorNotice v-if="listError || readError" :error="listError ?? readError" :title="t(listError ? 'superAgent.listError' : 'superAgent.readError')">
        <UiButton size="sm" @click="listError ? loadSessions() : readHistory()">{{ t("errors.retry") }}</UiButton>
      </ErrorNotice>
      <AgentNotice v-if="status === 'failed'" tone="danger" :text="t('superAgent.failed')" />
      <AgentNotice v-if="cancelling" tone="progress" :text="t('superAgent.cancelling')" />
      <ErrorNotice v-if="cancelError" :error="cancelError" :title="t('superAgent.cancelError')" />
      <ErrorNotice v-if="sendError || usageError" :error="sendError ?? usageError" :title="t(sendError ? 'superAgent.sendError' : 'superAgent.usageError')">
        <UiButton size="sm" :disabled="sending || (!!sendError && !canSend)" @click="sendError ? send() : refreshUsage()">{{ t("errors.retry") }}</UiButton>
      </ErrorNotice>
      <AgentNotice v-if="selectedSession?.archived" :text="t('agent.archived')" />
      <AgentNotice v-else-if="blocked || status === 'ended'" :text="blocked?.message ?? t('superAgent.ended')">
        <UiButton v-if="blocked?.action === 'retry'" size="sm" @click="refreshUsage">{{ t("errors.retry") }}</UiButton>
        <UiButton v-else-if="blocked?.action === 'billing' && !platform.mobile" size="sm" @click="account?.openSettings('plans')">{{ t("errors.viewBilling") }}</UiButton>
        <UiButton v-if="blocked && canConfigure && hasMachines" size="sm" @click="configOpen = true">{{ t("superAgent.switchToByoa") }}</UiButton>
        <UiButton v-if="!blocked" size="sm" @click="newConversation">{{ t("superAgent.new") }}</UiButton>
      </AgentNotice>
    </template>
    <template #composer>
      <SessionComposer v-if="!selectedSession?.archived" ref="composer" v-model="draft" v-model:attachments="attachments" :location="null" :hosted="{ sessionId: selected }" :disabled="!canSend" :submitting="sending" :can-cancel="canCancel" @submit="send" @cancel="cancel">
        <template #context>
          <span class="flex min-w-0 items-center gap-1.5 text-xs text-ui-text-muted"><UsersRound :size="14" class="shrink-0" aria-hidden="true" /><span class="truncate">{{ t('superAgent.shared', { team: account?.team.value?.name ?? '' }) }}</span></span>
        </template>
      </SessionComposer>
    </template>
  </SessionConversationPane>

  <SuperAgentMemoryDialog v-if="memoryOpen && account?.teamId.value" :team-id="account.teamId.value"
    :api="account.central" @close="memoryOpen = false" />
  <SuperAgentConfigDialog
    v-if="configOpen && config && account?.teamId.value"
    :team-id="account.teamId.value"
    :config="config"
    :machines="account.machines.value"
    :local-machine-id="account.localMachineId.value"
    :api="account.central"
    @saved="applyConfig"
    @close="configOpen = false"
  />
  <ConfirmDialog
    v-if="sessionConfirmation && selectedSession"
    :title="sessionConfirmation.label"
    :description="sessionConfirmation.description"
    :confirm-label="sessionConfirmation.label"
    :tone="sessionAction === 'delete' ? 'danger' : 'primary'"
    :confirm-disabled="sessionActionsDisabled || sending || !sessionActionAvailable"
    :confirm="confirmSessionChange"
    @close="sessionAction = undefined"
  />
</template>
