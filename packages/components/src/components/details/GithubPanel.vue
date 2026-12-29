<script setup lang="ts">
import { CircleCheck, CircleDot, Copy, ExternalLink, GitMerge, GitPullRequest, GitPullRequestClosed, Link2, ListPlus, RefreshCw } from "@lucide/vue"
import { useAsyncState, useEventBus } from "@vueuse/core"
import { computed, ref, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { GithubAppSettings, GithubRepositoryItem } from "@deskfleet/client/central"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { withGithubReference, writeGithubItemDrag } from "../../services/github-composer-reference.ts"
import { githubSettingsChanged } from "../../services/github-settings-events.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useWorkspaceAgentDrafts } from "../../stores/workspace-agent-drafts.ts"
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"
import UiScrollArea from "../common/UiScrollArea.vue"
import UiSelect from "../common/UiSelect.vue"
import UiSwitch from "../common/UiSwitch.vue"

const props = defineProps<{ sessionId?: string; workspaceId?: string; insertDisabled?: boolean }>()
const emit = defineEmits<{ insert: [item: GithubRepositoryItem] }>()
const { t } = useI18n()
const client = usePlatformClient()
const fleet = useFleetStore()
const agents = useAgentSessionsStore()
const account = useAccountSession()
const session = computed(() => props.sessionId ? fleet.findSession(props.sessionId) : undefined)
const workspace = computed(() => (props.workspaceId ? fleet.findWorkspace(props.workspaceId) : session.value)?.workspace)
const repositories = computed(() => workspace.value?.githubRepositories ?? [])
const selectedRepository = ref("")
const repository = computed(() => repositories.value.includes(selectedRepository.value) ? selectedRepository.value : repositories.value[0])
const kind = ref<GithubRepositoryItem["kind"]>("issue")
const kinds = ["issue", "pullRequest"] as const
const includeClosed = ref(false)
const pageCursors = ref<string[]>([])
const cursor = computed(() => pageCursors.value.at(-1))
const page = computed(() => pageCursors.value.length + 1)
const stateColors = { open: "text-ui-success", closed: "text-ui-danger", merged: "text-purple-500" }
const pullRequestIcons = { open: GitPullRequest, closed: GitPullRequestClosed, merged: GitMerge }
function itemIcon(item: GithubRepositoryItem) {
  if (item.kind === "pullRequest") return pullRequestIcons[item.state]
  return item.state === "closed" ? CircleCheck : CircleDot
}
const scope = computed(() => {
  const workspaceId = workspace.value?.id
  return fleet.catalogIdentity && workspaceId ? { ...fleet.catalogIdentity, workspaceId } : undefined
})
const archiveState = computed(() => session.value?.session.archiveState)
const canInsert = computed(() => !!scope.value && !props.insertDisabled && (!archiveState.value || archiveState.value === "active"))
const access = useAsyncState(async (known?: GithubAppSettings) => known ?? await account?.central.githubSettings(),
  undefined, { immediate: !!account })
const permitted = computed(() => !!(access.state.value?.configured && access.state.value.authorized && access.state.value.actAsYou))
useEventBus(githubSettingsChanged).on(event => {
  if (event.central === account?.central) void access.executeImmediate(event.settings)
})
const { state: result, error, isLoading, executeImmediate: reload } = useAsyncState(async () => {
  if (!repository.value || !permitted.value || !account) return
  const [owner, repo] = repository.value.split("/") as [string, string]
  return account.central.githubRepositoryItems({ owner, repo, kind: kind.value, includeClosed: includeClosed.value, cursor: cursor.value })
}, undefined, { immediate: false })
watch([repository, kind, includeClosed], () => { pageCursors.value = [] }, { flush: "sync" })
watch([repository, kind, includeClosed, cursor, permitted], () => { void reload() }, { immediate: true })
function failureText(reason: unknown): string { return reason instanceof Error ? reason.message : String(reason) }
function nextPage(): void {
  if (result.value?.nextCursor) pageCursors.value.push(result.value.nextCursor)
}
function refresh(): void {
  if (permitted.value) void reload()
  else void access.executeImmediate()
}

function drag(event: DragEvent, item: GithubRepositoryItem): void {
  if (!scope.value || !event.dataTransfer) return
  writeGithubItemDrag(event.dataTransfer, scope.value, item)
}
function insert(item: GithubRepositoryItem): void {
  if (!canInsert.value) return
  if (props.sessionId) agents.draftAttachments[props.sessionId] = withGithubReference(agents.draftAttachments[props.sessionId] ?? [], item)
  else if (props.workspaceId) useWorkspaceAgentDrafts().addGithubReference(props.workspaceId, item)
  emit("insert", item)
}
function openItemInBrowser(item: GithubRepositoryItem): void {
  if (client.openExternal) void client.openExternal(item.url).catch(() => {})
  else window.open(item.url, "_blank", "noopener,noreferrer")
}
</script>

<template>
  <section class="flex h-full min-h-0 flex-col bg-ui-canvas text-ui-text" :aria-label="t('githubSettings.title')">
    <header v-if="repository" class="flex min-w-0 flex-wrap items-center gap-2 border-b border-ui-border px-3 py-2">
      <UiSelect v-if="repositories.length > 1" :model-value="repository" :options="repositories.map(value => ({ value, label: value }))" :aria-label="t('githubPanel.repository')" class="min-w-0 flex-1" @update:model-value="selectedRepository = $event" />
      <span v-else class="min-w-0 flex-1 truncate text-[13px] font-medium" :title="repository">{{ repository }}</span>
      <UiButton v-if="account" size="icon" variant="ghost" :label="t('githubPanel.refresh')" :disabled="access.isLoading.value || isLoading" @click="refresh"><RefreshCw :size="14" aria-hidden="true" /></UiButton>
    </header>
    <p v-if="!repository" class="m-3 text-sm text-ui-text-muted">{{ t("githubPanel.noRepository") }}</p>
    <div v-else-if="access.error.value" class="m-3 flex flex-col items-start gap-2 text-sm">
      <p class="m-0 text-ui-danger" role="alert">{{ failureText(access.error.value) }}</p>
      <UiButton size="sm" @click="access.executeImmediate()">{{ t("errors.retry") }}</UiButton>
      <RouterLink v-if="account" :to="{ name: 'settings-github' }" class="text-ui-accent">{{ t("githubSettings.returnToSettings") }}</RouterLink>
    </div>
    <p v-else-if="access.isLoading.value" role="status" class="m-3 text-sm text-ui-text-muted">{{ t("githubPanel.loading") }}</p>
    <p v-else-if="!access.state.value?.configured" role="status" class="m-3 text-sm text-ui-text-muted">{{ t("githubSettings.unavailable") }}</p>
    <div v-else-if="!permitted" class="m-3 flex flex-col items-start gap-2 text-sm">
      <p class="m-0 text-ui-text-muted">{{ t("githubPanel.connect") }}</p>
      <RouterLink :to="{ name: 'settings-github' }" class="text-ui-accent">{{ t("githubSettings.returnToSettings") }}</RouterLink>
    </div>
    <template v-else>
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-ui-border px-2 py-1.5">
        <div class="flex gap-1">
          <button v-for="option in kinds" :key="option" type="button" :aria-pressed="kind === option" :class="kind === option ? 'bg-ui-hover text-ui-text' : 'text-ui-text-muted hover:text-ui-text'" class="rounded-md px-2 py-1 text-xs font-medium" @click="kind = option">{{ t(`githubPanel.${option}`) }}</button>
        </div>
        <label class="flex cursor-pointer items-center gap-2 px-1 text-xs text-ui-text-muted">
          {{ t("githubPanel.showClosed") }}<UiSwitch v-model="includeClosed" :aria-label="t('githubPanel.showClosed')" />
        </label>
      </div>
      <p v-if="isLoading" role="status" class="m-3 text-sm text-ui-text-muted">{{ t("githubPanel.loading") }}</p>
      <div v-else-if="error" class="m-3 flex flex-col items-start gap-2 text-sm">
        <p class="m-0 text-ui-danger" role="alert">{{ failureText(error) }}</p>
        <UiButton size="sm" @click="reload()">{{ t("errors.retry") }}</UiButton>
        <RouterLink :to="{ name: 'settings-github' }" class="text-ui-accent">{{ t("githubSettings.returnToSettings") }}</RouterLink>
      </div>
      <UiScrollArea v-else-if="result" :key="`${repository}:${kind}:${page}`" class="min-h-0 flex-1">
        <ul v-if="result.items.length" class="m-0 list-none p-0">
          <li v-for="item in result.items" :key="item.url" :data-github-item="item.number">
            <UiContextMenu :label="`#${item.number} ${item.title}`" menu-class="w-48">
              <div draggable="true" class="group flex cursor-grab items-start gap-2 border-b border-ui-border px-3 py-2.5 hover:bg-ui-hover active:cursor-grabbing" @dragstart="drag($event, item)">
                <component :is="itemIcon(item)" :class="stateColors[item.state]" :size="15" aria-hidden="true" class="mt-0.5 shrink-0" />
                <a :href="item.url" target="_blank" rel="noopener noreferrer" draggable="false" class="min-w-0 flex-1 break-words text-[13px] leading-snug text-ui-text hover:underline">
                  {{ item.title }}<span class="mt-1 block text-xs text-ui-text-muted">#{{ item.number }} · {{ t(`githubPanel.state.${item.state}`) }}</span>
                </a>
                <UiButton size="icon" variant="ghost" :disabled="!canInsert" :label="t('githubPanel.insert', { number: item.number })" @click="insert(item)"><ListPlus :size="16" aria-hidden="true" /></UiButton>
              </div>
              <template #menu>
                <UiMenuItem :icon="ListPlus" :disabled="!canInsert" data-github-action="insert" @select="insert(item)">{{ t("contextMenu.insertReference") }}</UiMenuItem>
                <UiMenuItem :icon="ExternalLink" data-github-action="open" @select="openItemInBrowser(item)">{{ t("contextMenu.openInBrowser") }}</UiMenuItem>
                <UiMenuSeparator />
                <UiMenuItem :icon="Link2" data-github-action="copy-url" @select="copyClipboardText(item.url)">{{ t("agent.contextMenu.copyLink") }}</UiMenuItem>
                <UiMenuItem :icon="Copy" data-github-action="copy-number" @select="copyClipboardText(`#${item.number}`)">{{ t("contextMenu.copyNumber", { number: item.number }) }}</UiMenuItem>
              </template>
            </UiContextMenu>
          </li>
        </ul>
        <p v-else role="status" class="m-3 text-sm text-ui-text-muted">{{ t(kind === "issue" ? "githubPanel.emptyIssues" : "githubPanel.emptyPullRequests") }}</p>
      </UiScrollArea>
      <nav :aria-label="t('githubPanel.pagination')" class="mt-auto flex items-center justify-between gap-1 border-t border-ui-border px-3 py-2">
        <UiButton size="sm" :disabled="page <= 1 || isLoading" @click="pageCursors.pop()">{{ t("githubPanel.previous") }}</UiButton>
        <span aria-live="polite" class="text-xs text-ui-text-muted">{{ t("githubPanel.page", { page }) }}</span>
        <UiButton size="sm" :disabled="!result?.nextCursor" @click="nextPage">{{ t("githubPanel.next") }}</UiButton>
      </nav>
    </template>
  </section>
</template>
