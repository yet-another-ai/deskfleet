<script setup lang="ts">
import { ExternalLink, Eye, EyeOff, Pencil, Trash2 } from "@lucide/vue"
import { useAsyncState } from "@vueuse/core"
import { DialogTitle } from "reka-ui"
import { computed, ref, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import { useRoute, useRouter } from "vue-router"
import type { CatalogDirectory } from "@deskfleet/client/catalog"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useHiddenWorkspaces } from "../../composables/useHiddenWorkspaces.ts"
import { useOpenInNewWindow } from "../../composables/useOpenInNewWindow.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { usesWorkspaceNavigation, workspaceAgentRoute } from "../../services/workspace-agent-navigation.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useCatalogEditsStore } from "../../stores/catalog-edits.ts"
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"
import UiDialog from "../common/UiDialog.vue"
import WorkspaceEditDialog from "./WorkspaceEditDialog.vue"

const props = defineProps<{ workspaceId: string; machineId: string; name: string; directories: CatalogDirectory[]; trusted?: boolean; disabled?: boolean }>()
const { t } = useI18n()
const client = usePlatformClient()
const fleet = useFleetStore()
const edits = useCatalogEditsStore()
const edit = computed(() => edits.workspaces.get(props.workspaceId))
const account = useAccountSession()
const newWindow = useOpenInNewWindow()
const hiddenWorkspaces = useHiddenWorkspaces()
const mobile = computed(() => !!client.mobile)
const hidden = computed(() => hiddenWorkspaces.isHidden(props.machineId, props.workspaceId))
const canOpenInNewWindow = computed(() =>
  newWindow.canOpen({ mode: "workspace", machineId: props.machineId, workspaceId: props.workspaceId }),
)
const route = useRoute()
const router = useRouter()
const menu = useTemplateRef<InstanceType<typeof UiContextMenu>>("menu")
const dialog = ref<"edit" | "delete">()
const workspaceSessions = computed(() => fleet.findWorkspace(props.workspaceId)?.workspace.sessions ?? [])
const { isLoading: pending, error, executeImmediate: remove } = useAsyncState(async () => {
  const path = route.fullPath
  const ownsPage = activeWorkspace() === props.workspaceId
  if (workspaceSessions.value.length) await fleet.deleteWorkspace(props.workspaceId, { deleteSessions: true })
  else await fleet.deleteWorkspace(props.workspaceId)
  hiddenWorkspaces.unhide(props.machineId, props.workspaceId)
  dialog.value = undefined
  if (ownsPage && path === route.fullPath && selectedMachine()) {
    await router.replace(usesWorkspaceNavigation(client, !!account)
      ? workspaceAgentRoute(props.machineId, null, account?.teamId.value)
      : { name: "new-session" })
  }
}, undefined, { immediate: false })

function selectedMachine(): boolean {
  return !account || account.machineId.value === props.machineId
}
function activeWorkspace(): string | undefined {
  if (!selectedMachine()) return
  if (route.name === "session") return fleet.findSession(String(route.params.sessionId))?.workspace?.id
  if (route.name === "workspace-agent") return String(route.params.workspaceId)
  if (route.name === "worktree") return fleet.findWorktree(String(route.params.worktreeId))?.workspace?.id
  if (route.name === "terminal") return fleet.findTerminal(String(route.params.terminalId))?.workspace?.id
}
function choose(action: "edit" | "delete"): void {
  if (props.disabled || pending.value || (action === "delete" && edit.value?.pending)) return
  // Mount the dialog before the menu unmounts so close/focus handlers see it.
  error.value = undefined
  dialog.value = action
  menu.value?.focusTrigger()
}
function toggleHidden(): void {
  if (hidden.value) hiddenWorkspaces.unhide(props.machineId, props.workspaceId)
  else hiddenWorkspaces.hide(props.machineId, props.workspaceId)
}
function openInNewWindow(): void {
  const to = usesWorkspaceNavigation(client, !!account)
    ? workspaceAgentRoute(props.machineId, props.workspaceId, account?.teamId?.value)
    : { name: "new-session" }
  newWindow.openRoute(to, {
    mode: "workspace",
    machineId: props.machineId,
    workspaceId: props.workspaceId,
  })
}
function confirm(): void {
  if (!pending.value && !props.disabled && !edit.value?.pending) void remove()
}

const itemClass = computed(() => mobile.value ? "min-h-11" : undefined)

defineExpose({ cursor: computed(() => menu.value?.cursor), pointerReference: computed(() => menu.value?.pointerReference ?? null), openActions: (event?: Event) => menu.value?.openAtElement(event) })
</script>

<template>
  <UiContextMenu ref="menu" :label="name" menu-class="w-48" :prevent-outside-dismiss="!!dialog">
    <template #default="{ openActions }"><slot :open-actions="openActions" /></template>
    <template #menu>
      <UiMenuItem v-if="canOpenInNewWindow" :icon="ExternalLink" :class="itemClass" data-workspace-action="open-in-new-window" @select="openInNewWindow">{{ t("agent.openInNewWindow") }}</UiMenuItem>
      <UiMenuSeparator v-if="canOpenInNewWindow" />
      <UiMenuItem :icon="Pencil" :class="itemClass" :disabled="disabled" @select="choose('edit')">{{ t("workspace.edit") }}</UiMenuItem>
      <UiMenuItem :icon="hidden ? Eye : EyeOff" :class="itemClass" :data-workspace-action="hidden ? 'unhide' : 'hide'" @select="toggleHidden">{{ t(hidden ? "workspace.unhide" : "workspace.hide") }}</UiMenuItem>
      <UiMenuItem :icon="Trash2" danger :class="itemClass" :disabled="disabled || edit?.pending" @select="choose('delete')">{{ t("workspace.delete") }}</UiMenuItem>
    </template>
  </UiContextMenu>
  <p v-if="!dialog && edit?.error" role="alert" class="mx-2.5 my-1 text-xs text-ui-danger">
    {{ edit.error }} <button type="button" :disabled="disabled" @click="choose('edit')">{{ t('folderPicker.retry') }}</button>
  </p>
  <WorkspaceEditDialog v-if="dialog === 'edit'" v-bind="props" @close="dialog = undefined" />
  <UiDialog v-else-if="dialog === 'delete'" v-slot="{ close }" class="w-[24rem]" :prevent-close="pending" @close="dialog = undefined">
    <DialogTitle class="ui-dialog-title">{{ t('workspace.delete') }}</DialogTitle>
    <p class="m-0 mt-3 text-sm leading-relaxed">{{ workspaceSessions.length ? t('workspace.deleteSessionsQuestion', { name, count: workspaceSessions.length }, workspaceSessions.length) : t('workspace.deleteQuestion', { name }) }}</p>
    <p v-if="error" role="alert" class="mb-0 mt-3 text-sm text-ui-danger">{{ error instanceof Error ? error.message : String(error) }}</p>
    <div class="ui-dialog-actions">
      <UiButton type="button" :disabled="pending" @click="close">{{ t('catalog.cancel') }}</UiButton>
      <UiButton variant="danger" type="button" :disabled="pending || disabled" @click="confirm">{{ t(workspaceSessions.length ? 'workspace.confirmDeleteSessions' : 'catalog.confirmDelete') }}</UiButton>
    </div>
  </UiDialog>
</template>
