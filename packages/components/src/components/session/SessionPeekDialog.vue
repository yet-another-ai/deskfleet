<script setup lang="ts">
import { Folder, FolderOpen, GitBranch, Laptop } from "@lucide/vue"
import { useEventListener, usePreferredReducedMotion } from "@vueuse/core"
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, useTemplateRef, watch, type Component } from "vue"
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useFileTarget } from "../../composables/useFileTarget.ts"
import { useMachineRuntimes } from "../../composables/useMachineRuntimes.ts"
import { useSessionLabel } from "../../composables/useSessionLabel.ts"
import { useSpring } from "../../composables/useSpring.ts"
import { useAgentSessionsStore, type SessionConversationPreview } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import AgentConversation from "./AgentConversation.vue"

export interface SessionPeekAction {
  id: string
  label: string
  icon: Component
  tone?: "accent" | "danger"
  disabled?: boolean
  opensDialog?: boolean
  run: () => void
}

const props = withDefaults(defineProps<{
  sessionId: string
  title: string
  machineId?: string
  machineName?: string
  context?: "directory" | "worktree"
  online?: boolean
  actions?: readonly SessionPeekAction[]
  initialPreview?: SessionConversationPreview | null
  openingPointerId?: number | null
}>(), { online: true, openingPointerId: null })

const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const sessionLabel = useSessionLabel()
const titleId = useId()
const displayTitle = computed(() => sessionLabel({ id: props.sessionId, title: props.title }))
const account = useAccountSession()
const runtimes = useMachineRuntimes()
const hostAgents = useAgentSessionsStore()
const hostFleet = useFleetStore()
const dialogEl = useTemplateRef<HTMLDialogElement>("dialogEl")
const scrollerEl = useTemplateRef<HTMLElement>("scrollerEl")
const reducedMotion = usePreferredReducedMotion()
const motion = useSpring(0, { positionThreshold: 0.001, velocityThreshold: 0.005 })
const progress = computed(() => reducedMotion.value === "reduce" ? 1 : Math.max(0, Math.min(1, motion.position.value)))
const closedBy = ref<"closerequest" | "any">(props.openingPointerId != null ? "closerequest" : "any")
const closing = ref(false)
const loading = ref(props.initialPreview === undefined)
const error = ref<string | null>(null)
const preview = shallowRef<SessionConversationPreview | null>(props.initialPreview ?? null)
let opener: HTMLElement | null = null
let alive = true
let activeOpeningPointer: number | null = props.openingPointerId ?? null
let ignoreOpeningReleaseUntil = 0
let swallowNextOpeningClick = false

function isOpeningReleaseActive(): boolean {
  return activeOpeningPointer !== null || performance.now() <= ignoreOpeningReleaseUntil
}
function releaseOpeningPointer(event: PointerEvent): void {
  if (activeOpeningPointer === null || event.pointerId !== activeOpeningPointer) return
  activeOpeningPointer = null
  ignoreOpeningReleaseUntil = performance.now() + 400
  swallowNextOpeningClick = true
  closedBy.value = "any"
}
useEventListener(window, "pointerup", releaseOpeningPointer, { capture: true })
useEventListener(window, "pointercancel", releaseOpeningPointer, { capture: true })
useEventListener(window, "pointerdown", event => {
  if (activeOpeningPointer !== null) return
  if (isOpeningReleaseActive() && event.pointerId === props.openingPointerId) return
  ignoreOpeningReleaseUntil = 0
  swallowNextOpeningClick = false
  closedBy.value = "any"
}, { capture: true })
useEventListener(window, "click", event => {
  if (activeOpeningPointer === null && !(swallowNextOpeningClick && performance.now() <= ignoreOpeningReleaseUntil)) return
  swallowNextOpeningClick = false
  event.preventDefault()
  event.stopPropagation()
}, { capture: true })

const targetState = computed(() => props.machineId ? runtimes?.opened.get(props.machineId)?.state : undefined)
const targetAgents = computed(() => targetState.value
  ? useAgentSessionsStore(targetState.value)
  : (!props.machineId || !account || account.machineId.value === props.machineId || hostFleet.targetId === props.machineId ? hostAgents : undefined))
const resourceTarget = useFileTarget(() => props.machineId ?? hostFleet.targetId)
const directoryName = computed(() => {
  const fleet = targetState.value ? useFleetStore(targetState.value) : hostFleet
  const machine = fleet.machines.find(m => m.id === (props.machineId ?? fleet.targetId))
  const workspace = machine?.workspaces.find(w => w.sessions.some(s => s.id === props.sessionId))
  const session = machine?.sessions.find(s => s.id === props.sessionId) ?? workspace?.sessions.find(s => s.id === props.sessionId)
  const path = props.context === "worktree" ? workspace?.directories[0]?.path : (session?.worktree?.directories[0]?.path ?? workspace?.directories[0]?.path)
  const trimmed = path?.replace(/[\\/]+$/u, "")
  return trimmed ? (trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1) || trimmed) : workspace?.name
})
const hasMessages = computed(() => Boolean(preview.value && (preview.value.events.length > 0 || preview.value.snapshot.inputs.length > 0)))

function finishClose(): void {
  if (dialogEl.value?.open) dialogEl.value.close()
  if (opener?.isConnected) opener.focus({ preventScroll: true })
  opener = null
  emit("close")
}
function requestClose(): void {
  if (closing.value) return
  closing.value = true
  if (reducedMotion.value === "reduce") finishClose()
  else motion.setTarget(0)
}
function runAction(action: SessionPeekAction): void {
  if (action.disabled || closing.value) return
  closing.value = true
  if (dialogEl.value?.open) dialogEl.value.close()
  opener = null
  emit("close")
  action.run()
}
function handleCancel(): void {
  if (isOpeningReleaseActive()) return
  requestClose()
}
function handleDialogClick(event: MouseEvent): void {
  if (isOpeningReleaseActive()) return
  const el = dialogEl.value
  if (!el || event.target !== el || (typeof HTMLDialogElement !== "undefined" && "closedBy" in HTMLDialogElement.prototype)) return
  const r = el.getBoundingClientRect()
  if (event.clientY < r.top || event.clientY > r.bottom || event.clientX < r.left || event.clientX > r.right) requestClose()
}

watch([closing, motion.isActive], ([isClosing, active]) => { if (isClosing && !active) finishClose() })

onMounted(async () => {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  window.getSelection()?.removeAllRanges()
  const el = dialogEl.value
  if (el && !el.open) typeof el.showModal === "function" ? el.showModal() : el.setAttribute("open", "")
  motion.setTarget(1)
  if (props.initialPreview === undefined && targetAgents.value) {
    try {
      const loaded = await targetAgents.value.readConversationPreview(props.sessionId)
      if (alive) preview.value = loaded
    } catch (reason) {
      if (alive) error.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      if (alive) loading.value = false
    }
  } else {
    loading.value = false
  }
  await nextTick()
  if (scrollerEl.value) scrollerEl.value.scrollTop = scrollerEl.value.scrollHeight
})
onBeforeUnmount(() => {
  alive = false
  if (dialogEl.value?.open) dialogEl.value.close()
})
</script>

<template>
  <dialog
    ref="dialogEl"
    :closedby="closedBy"
    class="session-peek-dialog app-no-drag select-none [-webkit-user-select:none] [-webkit-touch-callout:none]"
    data-session-peek-dialog
    :aria-labelledby="titleId"
    :style="{ opacity: progress, transform: `scale(${0.94 + 0.06 * progress})` }"
    @cancel.prevent="handleCancel"
    @close="!closing && ((closing = true), finishClose())"
    @click="handleDialogClick"
    @keydown.escape.prevent="requestClose"
  >
    <section class="flex h-[54dvh] max-h-[34rem] min-h-60 flex-col overflow-hidden rounded-2xl border border-ui-border bg-ui-canvas shadow-ui-dialog" data-session-peek-card>
      <header class="shrink-0 border-b border-ui-border/70 bg-ui-surface/95 px-3.5 py-2.5">
        <h2 :id="titleId" class="m-0 truncate text-sm font-semibold text-ui-text">{{ displayTitle }}</h2>
        <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-4 text-ui-text-faint">
          <span v-if="machineName" class="inline-flex min-w-0 items-center gap-1 truncate"><Laptop :size="11" :stroke-width="1.75" class="shrink-0" aria-hidden="true" /><span class="truncate">{{ machineName }}</span></span>
          <span v-if="directoryName" class="inline-flex min-w-0 items-center gap-1 truncate"><Folder :size="11" :stroke-width="1.75" class="shrink-0" aria-hidden="true" /><span class="truncate">{{ directoryName }}</span></span>
          <span v-if="context === 'worktree'" class="inline-flex min-w-0 items-center gap-1 truncate"><component :is="context === 'worktree' ? GitBranch : FolderOpen" :size="11" :stroke-width="1.75" class="shrink-0" aria-hidden="true" /><span class="truncate">{{ t("session.worktree") }}</span></span>
        </div>
      </header>
      <div ref="scrollerEl" data-peek-scroll tabindex="0" class="min-h-44 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-3.5 outline-none [-webkit-overflow-scrolling:touch]">
        <div v-if="loading && !preview" class="flex flex-col gap-3 py-4" role="status" :aria-label="t('agent.peek.loading')">
          <span class="block h-4 w-3/4 animate-pulse rounded bg-ui-border/60" aria-hidden="true" />
          <span class="block h-16 w-full animate-pulse rounded-xl bg-ui-border/45" aria-hidden="true" />
          <span class="block h-4 w-2/3 animate-pulse rounded bg-ui-border/60" aria-hidden="true" />
        </div>
        <p v-else-if="error" role="alert" class="m-0 py-8 text-center text-sm text-ui-danger">{{ error }}</p>
        <p v-else-if="!online && !preview" class="m-0 py-8 text-center text-sm text-ui-text-muted">{{ t("agent.peek.offline") }}</p>
        <p v-else-if="!hasMessages" class="m-0 py-8 text-center text-sm text-ui-text-muted">{{ t("agent.peek.empty") }}</p>
        <div v-else-if="preview" class="flex flex-col gap-3">
          <div v-if="preview.hasEarlier" class="flex justify-center">
            <span class="rounded-full border border-ui-border/70 bg-ui-surface px-2.5 py-0.5 text-[11px] text-ui-text-faint">{{ t("agent.peek.recentNotice") }}</span>
          </div>
          <AgentConversation :snapshot="preview.snapshot" :events="preview.events" :session-id="sessionId" :resource-target="resourceTarget" disabled />
        </div>
      </div>
    </section>

    <div v-if="actions?.length" class="flex shrink-0 flex-col gap-0.5 rounded-2xl border border-ui-border bg-ui-surface/95 p-1.5 shadow-ui-dialog" data-session-peek-actions>
      <button
        v-for="item in actions"
        :key="item.id"
        type="button"
        :data-peek-action="item.id"
        :disabled="item.disabled"
        class="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm ui-motion disabled:pointer-events-none disabled:op-45"
        :class="item.tone === 'accent' ? 'font-medium text-ui-accent hover:bg-ui-hover active:bg-ui-active' : item.tone === 'danger' ? 'text-ui-danger hover:bg-ui-danger/8 active:bg-ui-danger/14' : 'text-ui-text hover:bg-ui-hover active:bg-ui-active'"
        @click="runAction(item)"
      >
        <component :is="item.icon" :size="15" :stroke-width="item.tone === 'accent' ? 2 : 1.75" class="shrink-0" :class="!item.tone && 'text-ui-text-muted'" aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
      </button>
    </div>
  </dialog>
</template>
