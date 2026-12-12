<script setup lang="ts">
import { Check, LoaderCircle, WandSparkles } from "@lucide/vue"
import { useConfirmDialog } from "@vueuse/core"
import { DialogDescription, DialogTitle } from "reka-ui"
import { computed, onScopeDispose, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentSessionContext } from "@deskfleet/protocol/agent"
import type { GitPreparationSnapshot } from "@deskfleet/protocol/git"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import type { SessionTarget } from "../../stores/fleet.ts"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"
import UiScrollArea from "../common/UiScrollArea.vue"

const props = defineProps<{ location: SessionTarget; context: AgentSessionContext; disabled?: boolean }>()
const baseRevisions = defineModel<GitPreparationSnapshot["baseRevisions"]>("baseRevisions")
const branches = defineModel<string[]>("branches", { default: () => [] })
const emit = defineEmits<{ busy: [value: boolean] }>()
const agents = useAgentSessionsStore()
const { t } = useI18n()
const busy = ref(false)
const result = ref<GitPreparationSnapshot>()
const error = ref<string>()
const dialog = useConfirmDialog()
const { isRevealed, confirm, cancel } = dialog
const confirmationPanel = useTemplateRef<InstanceType<typeof UiDialog>>("confirmationPanel")
let accepted = false
function accept(): void { accepted = true; confirmationPanel.value?.close() }
function closed(): void { if (accepted) void confirm(); else void cancel() }
function focusCancel(event: Event): void {
  const button = event.target instanceof HTMLElement && event.target.querySelector<HTMLElement>("[data-prepare-cancel]")
  if (button) { event.preventDefault(); button.focus() }
}
const hiddenCharacters = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu
function displayPath(path: string): string {
  if (!/^[\s"]|\s$/u.test(path) && path.search(hiddenCharacters) === -1) return path
  // JSON quoting distinguishes literal escapes, but leaves bidi controls and zero-width marks invisible.
  return JSON.stringify(path).replace(hiddenCharacters, character => {
    const hex = character.codePointAt(0)!.toString(16)
    return hex.length <= 4 ? `\\u${hex.padStart(4, "0")}` : `\\u{${hex}}`
  })
}
const cleanup = computed(() => result.value?.status === "cleanup_required")
const changedRepositories = computed(() => result.value?.repositories.filter(repository => repository.changes.length || repository.untrackedToDelete?.length) ?? [])
const ready = computed(() => result.value?.status === "ready")
const label = computed(() => t(busy.value ? "composer.prepare.loading" : ready.value ? "composer.prepare.ready" : "composer.prepare.action"))
const hint = computed(() => ready.value ? result.value!.repositories.map(repository => `${repository.root} → ${repository.branch}`).join("\n")
  : t(`composer.prepare.hint.${props.context}`))
let generation = 0

function setBusy(value: boolean): void { busy.value = value; emit("busy", value) }
function reset(): void {
  generation++
  cancel()
  result.value = undefined
  error.value = undefined
  baseRevisions.value = undefined
  branches.value = []
  setBusy(false)
}
watch([
  () => props.location.machine.id,
  () => props.location.workspace?.id,
  () => props.location.machine.online,
  () => JSON.stringify(props.location.workspace?.directories.map(directory => directory.path)),
  () => props.context,
], reset)
onScopeDispose(reset)
defineExpose({ reset })

async function prepare(): Promise<void> {
  const workspaceId = props.location.workspace?.id
  if (!workspaceId || busy.value || props.disabled || !props.location.machine.online) return
  reset()
  const token = generation
  const context = props.context
  setBusy(true)
  try {
    let snapshot = await agents.prepareGit(workspaceId, context)
    if (token !== generation) return
    while (snapshot.status === "confirmation_required" || snapshot.status === "cleanup_required") {
      result.value = snapshot
      accepted = false
      const decision = await dialog.reveal()
      if (decision.isCanceled || token !== generation) return
      snapshot = await agents.prepareGit(workspaceId, context, snapshot.confirmationToken)
      if (token !== generation) return
    }
    if (snapshot.status === "preparation_timeout") {
      result.value = undefined
      error.value = t("composer.prepare.timeout")
      return
    }
    if (snapshot.status === "remote_timeout") {
      result.value = undefined
      const key = snapshot.operation === "ls-remote" ? "composer.prepare.lookupTimeout" : "composer.prepare.fetchTimeout"
      error.value = `${t(key, { remote: snapshot.remote })}\n${t("composer.prepare.timeoutHint")}\n\n${snapshot.root}`
      return
    }
    result.value = snapshot
    baseRevisions.value = context === "worktree" ? snapshot.baseRevisions : undefined
    branches.value = [...new Set(snapshot.repositories.map(repository => repository.branch))]
  } catch (reason) {
    if (token === generation) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (token === generation) setBusy(false)
  }
}
</script>

<template>
  <button type="button" class="ml-auto inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text disabled:cursor-default disabled:opacity-50"
    :class="ready ? 'text-ui-success' : ''" :disabled="disabled || busy || !location.machine.online" :aria-busy="busy || undefined"
    :aria-label="label" :title="hint" data-prepare-session @click="prepare">
    <LoaderCircle v-if="busy" :size="15" class="animate-spin" aria-hidden="true" />
    <Check v-else-if="ready" :size="15" aria-hidden="true" />
    <WandSparkles v-else :size="15" :stroke-width="1.75" aria-hidden="true" />
    <span class="hidden sm:inline">{{ label }}</span>
  </button>
  <UiDialog v-if="error" v-slot="{ close }" :title="t('composer.prepare.failed')" class="w-[min(30rem,calc(100vw-2rem))] p-5" @close="error = undefined">
    <h2 class="m-0 text-base font-semibold">{{ t('composer.prepare.failed') }}</h2>
    <p role="alert" class="my-4 whitespace-pre-wrap break-words text-sm text-ui-danger">{{ error }}</p>
    <div class="flex justify-end"><UiButton @click="close">{{ t('files.close') }}</UiButton></div>
  </UiDialog>
  <UiDialog v-if="isRevealed" ref="confirmationPanel" v-slot="{ close }" described class="w-[min(34rem,calc(100vw-2rem))] p-5"
    @open-auto-focus="focusCancel" @close="closed">
    <DialogTitle class="m-0 text-base font-semibold">{{ t(cleanup ? 'composer.prepare.cleanupTitle' : 'composer.prepare.confirmTitle') }}</DialogTitle>
    <DialogDescription class="mb-3 text-sm text-ui-text-muted">{{ t(cleanup ? 'composer.prepare.cleanupDescription' : 'composer.prepare.confirmDescription') }}</DialogDescription>
    <UiScrollArea fade-size="sm" class="max-h-64 rounded-lg border border-ui-border bg-ui-canvas" content-class="space-y-3 p-3">
      <div v-for="repository in changedRepositories" :key="repository.root">
        <p class="m-0 whitespace-pre-wrap break-all text-xs font-medium text-ui-text">{{ displayPath(repository.root) }} → {{ displayPath(repository.branch) }}</p>
        <template v-if="repository.untrackedToDelete?.length">
          <h3 class="mb-0 mt-2 text-xs font-semibold text-ui-danger">{{ t('composer.prepare.untrackedToDelete') }}</h3>
          <ul class="mb-0 mt-1 pl-4 text-xs text-ui-text">
            <li v-for="path in repository.untrackedToDelete" :key="path" class="whitespace-pre-wrap break-all font-mono">{{ displayPath(path) }}</li>
          </ul>
        </template>
        <template v-if="repository.changes.length">
          <h3 v-if="cleanup" class="mb-0 mt-2 text-xs font-semibold text-ui-warning">{{ t('composer.prepare.trackedToDiscard') }}</h3>
          <ul class="mb-0 mt-1 pl-4 text-xs text-ui-text-muted">
            <li v-for="path in repository.changes" :key="path" class="whitespace-pre-wrap break-all font-mono">{{ displayPath(path) }}</li>
          </ul>
        </template>
      </div>
    </UiScrollArea>
    <p class="my-3 text-xs text-ui-text-muted">{{ t('composer.prepare.sharedDirectory') }}</p>
    <div class="flex justify-end gap-2">
      <UiButton data-prepare-cancel @click="close">{{ t('catalog.cancel') }}</UiButton>
      <UiButton variant="danger" data-prepare-confirm @click="accept">{{ t(cleanup ? 'composer.prepare.deleteAndPrepare' : 'composer.prepare.discard') }}</UiButton>
    </div>
  </UiDialog>
</template>
