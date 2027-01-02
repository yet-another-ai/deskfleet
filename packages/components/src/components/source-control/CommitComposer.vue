<script setup lang="ts">
import { AlertTriangle, ArrowDown, ArrowUp, Check, ChevronDown, CloudDownload, CloudUpload, RefreshCw, ShieldAlert, Sparkles } from "@lucide/vue"
import { computed, useId } from "vue"
import { useI18n } from "vue-i18n"
import type { GitOperationState } from "@deskfleet/protocol/git"
import { isImeKeyEvent } from "../../services/ime.ts"
import UiButton from "../common/UiButton.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import UiDropdownMenu from "../common/UiDropdownMenu.vue"
import { UiMenuItem } from "../common/ui-menu.ts"

const props = withDefaults(defineProps<{
  branch: string | null
  upstream?: string | null
  ahead?: number
  behind?: number
  stagedCount: number
  unstagedCount: number
  conflictedCount?: number
  operationState?: GitOperationState | null
  agentWorking?: boolean
  workspaceTrusted?: boolean
  hooksTrusted?: boolean
  hasWorkspace?: boolean
  committing?: boolean
  pushing?: boolean
  fetching?: boolean
  pulling?: boolean
  aborting?: boolean
  disabled?: boolean
  error?: string | null
  output?: string | null
}>(), {
  upstream: null,
  ahead: 0,
  behind: 0,
  conflictedCount: 0,
  operationState: null,
  agentWorking: false,
  workspaceTrusted: false,
  hasWorkspace: false,
  committing: false,
  pushing: false,
  fetching: false,
  pulling: false,
  aborting: false,
  disabled: false,
  error: null,
  output: null,
})

const emit = defineEmits<{
  commit: [payload: { message: string; amend: boolean; stageAllIfEmpty: boolean; pushAfter: boolean }]
  push: []
  fetch: []
  pull: []
  abortOperation: []
  trustWorkspace: []
}>()

const { t } = useI18n()
const message = defineModel<string>("message", { default: "" })
const amend = defineModel<boolean>("amend", { default: false })
const textareaId = useId()

const busy = computed(() => props.committing || props.pushing || props.fetching || props.pulling || props.aborting)
const effectiveHooksTrusted = computed(() => props.hooksTrusted ?? props.workspaceTrusted)
const needsWorkspaceTrust = computed(() => props.hasWorkspace && !props.workspaceTrusted)
const hasActiveOperation = computed(() => Boolean(props.operationState))
const isMergeInProgress = computed(() => props.operationState === "merge")
const effectiveAmend = computed(() => amend.value && !hasActiveOperation.value)
const hasAnyChanges = computed(() => props.stagedCount > 0 || props.unstagedCount > 0 || props.conflictedCount > 0)
const canStageAllOnCommit = computed(() => (
  props.stagedCount === 0
  && props.unstagedCount > 0
  && props.conflictedCount === 0
  && !effectiveAmend.value
  && !isMergeInProgress.value
))
const canCommit = computed(() => (
  !props.disabled
  && !busy.value
  && props.conflictedCount === 0
  && message.value.trim().length > 0
  && (props.stagedCount > 0 || canStageAllOnCommit.value || effectiveAmend.value || isMergeInProgress.value)
))
const canPush = computed(() => !props.disabled && !busy.value && Boolean(props.branch))
const canFetch = computed(() => !props.disabled && !busy.value)
const canPull = computed(() => (
  !props.disabled
  && !busy.value
  && Boolean(props.branch && props.upstream)
  && !props.operationState
))
const canCommitAndPush = computed(() => canCommit.value && Boolean(props.branch))
const commitButtonLabel = computed(() => {
  if (effectiveAmend.value) return t("sourceControl.amendCommit")
  if (canStageAllOnCommit.value) return t("sourceControl.stageAndCommit")
  return t("sourceControl.commit")
})
const pushButtonLabel = computed(() => {
  if (!props.upstream) return t("sourceControl.publishBranch")
  if (props.ahead > 0) return t("sourceControl.pushAhead", { count: props.ahead })
  return t("sourceControl.push")
})
const pullButtonLabel = computed(() => (
  props.behind > 0 ? t("sourceControl.pullBehind", { count: props.behind }) : t("sourceControl.pull")
))

function submit(pushAfter: boolean): void {
  if (pushAfter ? !canCommitAndPush.value : !canCommit.value) return
  emit("commit", {
    message: message.value,
    amend: effectiveAmend.value,
    stageAllIfEmpty: canStageAllOnCommit.value,
    pushAfter,
  })
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== "Enter" || (!event.ctrlKey && !event.metaKey)) return
  if (isImeKeyEvent(event)) return
  event.preventDefault()
  submit(event.shiftKey)
}
</script>

<template>
  <div class="flex shrink-0 flex-col gap-2 border-b border-ui-border bg-ui-canvas px-3 py-2.5" data-sc-composer>
    <div v-if="!effectiveHooksTrusted" class="flex items-center justify-between gap-2 rounded-md border border-ui-warning/35 bg-ui-warning/8 px-2.5 py-1.5 text-xs text-ui-text" role="status" data-sc-untrusted-banner>
      <div class="flex min-w-0 items-center gap-1.5">
        <ShieldAlert :size="14" :stroke-width="1.75" class="shrink-0 text-ui-warning" aria-hidden="true" />
        <span class="min-w-0 leading-snug">{{ needsWorkspaceTrust ? t("sourceControl.untrustedWorkspaceHint") : t("sourceControl.noWorkspaceTrustHint") }}</span>
      </div>
      <UiButton v-if="needsWorkspaceTrust" size="sm" variant="default" class="shrink-0" :disabled="disabled || busy" data-sc-trust-button @click="emit('trustWorkspace')">
        {{ t("sourceControl.trustAction") }}
      </UiButton>
    </div>

    <div v-if="operationState" class="flex items-center justify-between gap-2 rounded-md border border-ui-warning/35 bg-ui-warning/8 px-2.5 py-1.5 text-xs text-ui-warning" role="status" data-sc-operation-state>
      <span class="min-w-0 leading-snug">{{ t(`sourceControl.operationState.${operationState}`) }}</span>
      <UiButton
        type="button"
        size="sm"
        variant="default"
        class="shrink-0"
        :loading="aborting"
        :disabled="disabled || busy"
        data-sc-abort-operation
        @click="emit('abortOperation')"
      >
        {{ t(`sourceControl.abortOperation.${operationState}`) }}
      </UiButton>
    </div>

    <div v-if="conflictedCount > 0" class="flex items-center gap-1.5 rounded-md border border-ui-danger/35 bg-ui-danger/8 px-2.5 py-1.5 text-xs text-ui-danger" role="status" data-sc-conflicts-banner>
      <AlertTriangle :size="13" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
      <span class="min-w-0 leading-snug">{{ t("sourceControl.unresolvedConflictsHint", { count: conflictedCount }) }}</span>
    </div>

    <div v-if="agentWorking" class="flex items-center gap-1.5 rounded-md bg-ui-hover/70 px-2.5 py-1.5 text-xs text-ui-text-muted" role="status" data-sc-agent-working>
      <Sparkles :size="13" :stroke-width="1.75" class="shrink-0 text-ui-accent" aria-hidden="true" />
      <span>{{ t("sourceControl.agentWorkingNotice") }}</span>
    </div>

    <form class="flex flex-col gap-2" @submit.prevent="submit(false)">
      <label :for="textareaId" class="sr-only">{{ t("sourceControl.commitMessageLabel") }}</label>
      <textarea
        :id="textareaId"
        v-model="message"
        class="ui-input h-auto w-full resize-none font-mono text-xs leading-relaxed"
        style="field-sizing: content; min-block-size: 3lh; max-block-size: 8lh;"
        :placeholder="t('sourceControl.commitPlaceholder')"
        :disabled="disabled || busy"
        data-sc-commit-input
        @keydown="onKeydown"
      />

      <div class="flex flex-wrap items-center justify-between gap-2">
        <label class="inline-flex cursor-pointer select-none items-center gap-1.5 text-xs text-ui-text-muted">
          <UiCheckbox v-model="amend" :disabled="disabled || busy || hasActiveOperation" data-sc-amend-checkbox />
          <span>{{ t("sourceControl.amend") }}</span>
        </label>
        <div class="flex items-center gap-1.5" data-sc-sync-controls>
          <div v-if="ahead > 0 || behind > 0" class="flex items-center gap-1.5 font-mono text-[11px] text-ui-text-muted" data-sc-ahead-behind>
            <span v-if="ahead > 0" class="inline-flex items-center gap-0.5 text-ui-accent"><ArrowUp :size="11" :stroke-width="2" aria-hidden="true" />{{ ahead }}</span>
            <span v-if="behind > 0 && !canPull" class="inline-flex items-center gap-0.5 text-ui-warning"><ArrowDown :size="11" :stroke-width="2" aria-hidden="true" />{{ behind }}</span>
          </div>
          <UiButton
            type="button"
            variant="ghost"
            size="sm"
            class="!h-6 !px-1.5 text-[11px]"
            :loading="fetching"
            :disabled="!canFetch"
            data-sc-fetch-button
            @click="emit('fetch')"
          >
            <RefreshCw v-if="!fetching" :size="11.5" :stroke-width="1.75" aria-hidden="true" />
            <span>{{ t("sourceControl.fetch") }}</span>
          </UiButton>
          <UiButton
            v-if="upstream || behind > 0"
            type="button"
            :variant="behind > 0 ? 'default' : 'ghost'"
            size="sm"
            class="!h-6 gap-1 !px-1.5 text-[11px]"
            :loading="pulling"
            :disabled="!canPull"
            data-sc-pull-button
            @click="emit('pull')"
          >
            <CloudDownload v-if="!pulling" :size="12" :stroke-width="1.75" aria-hidden="true" />
            <span>{{ pullButtonLabel }}</span>
          </UiButton>
        </div>
      </div>

      <div class="flex items-center gap-1.5">
        <div class="flex min-w-0 flex-1 items-center">
          <UiButton
            type="submit"
            variant="primary"
            size="sm"
            class="min-w-0 flex-1 justify-center rounded-r-none"
            :loading="committing"
            :disabled="!canCommit"
            data-sc-commit-submit
          >
            <Check v-if="!committing" :size="14" :stroke-width="2" aria-hidden="true" />
            <span class="truncate">{{ commitButtonLabel }}</span>
          </UiButton>
          <UiDropdownMenu
            :label="t('sourceControl.moreCommitActions')"
            trigger-variant="button"
            trigger-class="!h-7 !rounded-l-none !border-l-0 !px-1.5"
            :disabled="!canCommit && !canPush && !canFetch && !canPull"
            menu-class="min-w-44"
          >
            <template #trigger><ChevronDown :size="13" :stroke-width="2" aria-hidden="true" /></template>
            <UiMenuItem :icon="Check" :disabled="!canCommit" data-sc-menu-commit @select="submit(false)">{{ commitButtonLabel }}</UiMenuItem>
            <UiMenuItem :icon="CloudUpload" :disabled="!canCommit || !branch" data-sc-menu-commit-push @select="submit(true)">{{ t("sourceControl.commitAndPush") }}</UiMenuItem>
            <UiMenuItem :icon="RefreshCw" :disabled="!canFetch" data-sc-menu-fetch @select="emit('fetch')">{{ t("sourceControl.fetch") }}</UiMenuItem>
            <UiMenuItem :icon="CloudDownload" :disabled="!canPull" data-sc-menu-pull @select="emit('pull')">{{ pullButtonLabel }}</UiMenuItem>
          </UiDropdownMenu>
        </div>

        <UiButton
          type="button"
          variant="default"
          size="sm"
          class="shrink-0 gap-1"
          :loading="pushing"
          :disabled="!canPush"
          data-sc-push-button
          @click="emit('push')"
        >
          <CloudUpload v-if="!pushing" :size="14" :stroke-width="1.75" aria-hidden="true" />
          <span>{{ pushButtonLabel }}</span>
        </UiButton>
      </div>
    </form>

    <p v-if="!hasAnyChanges && !effectiveAmend && !isMergeInProgress" class="m-0 text-[11px] text-ui-text-faint">{{ t("sourceControl.noChangesToCommit") }}</p>
    <pre v-if="error" class="m-0 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-md border border-ui-danger/35 bg-ui-danger/8 px-2.5 py-1.5 font-mono text-[11px] text-ui-danger" role="alert" data-sc-error>{{ error }}</pre>
    <pre v-else-if="output" class="m-0 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md border border-ui-border bg-ui-surface px-2.5 py-1.5 font-mono text-[11px] text-ui-text-muted" role="status" data-sc-output>{{ output }}</pre>
  </div>
</template>
