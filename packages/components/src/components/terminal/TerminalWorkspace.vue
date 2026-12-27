<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"
import UiTabTitle from "../common/UiTabTitle.vue"
import ErrorNotice from "../common/ErrorNotice.vue"
import { Bot, Circle, CircleAlert, CircleStop, Copy, LoaderCircle, Plus, RefreshCw, SquareTerminal, Unplug, X } from "@lucide/vue"
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from "reka-ui"
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch, type Component } from "vue"
import { useI18n } from "vue-i18n"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import { truncateGeneratedTitle } from "@deskfleet/protocol/titles"
import { useScrollFade } from "../../composables/useScrollFade.ts"
import { runBatch } from "../../services/run-batch.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import LiveTerminal, { type TerminalConnection } from "./LiveTerminal.vue"

/** Tabs over one owner's shells; the parent decides how the active tab is stored. */
const props = defineProps<{
  terminals: Pick<TerminalSummary, "id" | "cwd" | "kind" | "status">[]
  create: () => Promise<Pick<TerminalSummary, "id">>
  ensureTerminal?: () => Promise<Pick<TerminalSummary, "id">>
  readOnly?: boolean
}>()
const activeId = defineModel<string | undefined>("activeId")
const store = useTerminalsStore()
const { t } = useI18n()
const tabsList = useTemplateRef<InstanceType<typeof TabsList>>("tabsList")
const { fadeStyle: tabsFadeStyle } = useScrollFade(() => tabsList.value?.$el as HTMLElement | undefined, { fade: "x", size: "sm" })
const creating = ref(false)
const closing = ref(new Set<string>())
const closeFailures = ref(new Map<string, string>())
const closeError = computed(() => props.terminals.flatMap(({ id }, index) =>
  closeFailures.value.has(id) ? [tabName(id, index) + " — " + closeFailures.value.get(id)] : []).join("\n"))
let disposed = false
onBeforeUnmount(() => { disposed = true })
const error = shallowRef<unknown>(null)
// The running program's reported title, or a numbered shell until one arrives.
const tabName = (id: string, index: number) => store.titles[id]?.trim() || (props.terminals[index]?.kind === "acp" ? t("terminal.agent") : t("terminal.tab", { number: index + 1 }))
const tabsById = computed(() => new Map(props.terminals.map(terminal => [terminal.id, terminal])))
const agentTerminal = (id: string) => tabsById.value.get(id)?.kind === "acp"
const connection = ref<{ state: TerminalConnection; label: string }>({ state: "connecting", label: "" })
// Remounting the live view reattaches it, replaying history from the daemon.
const attempt = ref(0)
const icons: Record<TerminalConnection, { icon: Component; class: string }> = {
  connecting: { icon: LoaderCircle, class: "animate-spin text-ui-text-muted" },
  replaying: { icon: LoaderCircle, class: "animate-spin text-ui-text-muted" },
  connected: { icon: Circle, class: "fill-current text-ui-success" },
  disconnected: { icon: Unplug, class: "text-ui-warning" },
  ended: { icon: CircleStop, class: "text-ui-text-muted" },
  error: { icon: CircleAlert, class: "text-ui-danger" },
}
const broken = () => connection.value.state === "disconnected" || connection.value.state === "error"
function reconnect(): void {
  if (broken()) attempt.value++
}

function failed(reason: unknown): void {
  error.value = reason
}

function select(id: string): void {
  if (activeId.value !== id) connection.value = { state: "connecting", label: "" }
  activeId.value = id
}

async function create(start = props.create): Promise<void> {
  if (props.readOnly || creating.value) return
  creating.value = true
  error.value = null
  try { await select((await start()).id) }
  catch (reason) { failed(reason) }
  finally { creating.value = false }
}

function hangup(id: string): Promise<void> {
  return closeTabs([id])
}

function closeTabs(ids: string[]): Promise<void> {
  // Reserve queued tabs too. A second menu action or an exit event must
  // never dispatch a second hangup for a queued shell.
  const targets = ids.filter(id => !closing.value.has(id) && !agentTerminal(id))
  for (const id of targets) {
    closing.value.add(id)
    closeFailures.value.delete(id)
  }
  return runBatch(targets, 3, async id => {
    try {
      if (disposed || props.readOnly || !tabsById.value.has(id) || agentTerminal(id)) return
      await store.hangup(id)
    } catch (reason) {
      if (!disposed && tabsById.value.has(id)) closeFailures.value.set(id, reason instanceof Error ? reason.message : String(reason))
    } finally { closing.value.delete(id) }
  })
}

function hasOtherClosableTabs(id: string): boolean {
  return !props.readOnly && props.terminals.some(terminal => terminal.id !== id && terminal.kind !== "acp" && !closing.value.has(terminal.id))
}

function hangupOthers(id: string): Promise<void> {
  const targets = props.terminals.filter(terminal => terminal.id !== id && terminal.kind !== "acp").map(terminal => terminal.id)
  return closeTabs(targets)
}

// Typing `exit` ends the shell; close its tab instead of leaving an exited one behind.
watch(() => props.terminals, (next, previous) => {
  for (const id of closeFailures.value.keys()) if (!tabsById.value.has(id)) closeFailures.value.delete(id)
  if (props.readOnly) return
  const running = new Set(previous.filter(terminal => terminal.status === "running").map(terminal => terminal.id))
  for (const terminal of next) {
    if (terminal.status === "exited" && terminal.kind !== "acp" && running.has(terminal.id)) void hangup(terminal.id)
  }
})

// A hung-up tab hands focus to its neighbour; with no active tab, the first is shown.
function follow(ids: string[], previous: string[]): void {
  const active = activeId.value
  if (active && previous.includes(active) && !ids.includes(active)) {
    activeId.value = ids[Math.min(previous.indexOf(active), ids.length - 1)]
  } else if (!active && ids[0]) {
    activeId.value = ids[0]
  }
}
const ids = () => props.terminals.map(({ id }) => id)
watch(ids, (next, previous) => follow(next, previous))
// The parent's model listener is attached once mounted.
onMounted(() => {
  follow(ids(), [])
  if (!props.readOnly && !props.terminals.some(terminal => terminal.kind !== "acp") && props.ensureTerminal) void create(props.ensureTerminal)
})
</script>

<template>
  <TabsRoot :model-value="activeId" class="flex min-h-0 flex-1 flex-col" @update:model-value="select">
    <div class="flex h-8 min-w-0 shrink-0 items-center border-b border-ui-border">
      <div class="ui-scroll-mask flex h-full min-w-0 flex-1" :style="tabsFadeStyle">
        <TabsList ref="tabsList" :aria-label="t('terminal.tabs')" class="flex h-full min-w-0 flex-1 overflow-x-auto scrollbar-none" loop>
        <UiContextMenu
          v-for="(terminal, index) in terminals"
          :key="terminal.id"
          :label="tabName(terminal.id, index)"
          trigger-class="flex h-full shrink-0"
          menu-class="w-48"
        >
          <div
            role="presentation"
            class="ui-tab-size group flex h-full shrink-0 items-center border-r border-ui-border ui-motion"
            :class="activeId === terminal.id ? 'ui-nav-active' : 'text-ui-text-muted hover:bg-ui-hover hover:text-ui-text'"
            @pointerdown.middle.prevent
            @auxclick.middle.prevent.stop="hangup(terminal.id)"
          >
            <button
              v-if="activeId === terminal.id"
              type="button"
              class="ml-2 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded ui-motion"
              :class="broken() ? 'cursor-pointer hover:bg-current/15' : 'cursor-default'"
              :title="broken() ? `${connection.label} · ${t('terminal.reconnect')}` : connection.label"
              :aria-label="broken() ? `${connection.label} · ${t('terminal.reconnect')}` : connection.label"
              role="status"
              :data-connection="connection.state"
              @click="reconnect"
            ><component :is="icons[connection.state].icon" :size="connection.state === 'connected' ? 8 : 13" :stroke-width="2" :class="icons[connection.state].class" aria-hidden="true" /></button>
            <TabsTrigger
              :value="terminal.id"
              :data-terminal-id="terminal.id"
              :title="`${tabName(terminal.id, index)} — ${terminal.cwd}`"
              class="inline-flex h-full min-w-0 cursor-pointer items-center gap-1.5 pr-1 text-[13px]"
              :class="activeId === terminal.id ? 'pl-1.5' : 'pl-3'"
              @keydown.delete.prevent="hangup(terminal.id)"
            >
              <component :is="terminal.kind === 'acp' ? Bot : SquareTerminal" :size="13" class="shrink-0" aria-hidden="true" />
              <UiTabTitle>{{ tabName(terminal.id, index) }}</UiTabTitle>
              <span v-if="terminal.kind === 'acp'" class="shrink-0 text-[10px] text-current op-75">{{ t('terminal.readOnly') }}</span>
            </TabsTrigger>
            <button
              v-if="terminal.kind !== 'acp'"
              type="button"
              :aria-label="t('terminal.hangupTab', { name: tabName(terminal.id, index) })"
              :title="t('terminal.hangupHint')"
              :disabled="readOnly || closing.has(terminal.id)"
              class="pointer-events-none mr-1 inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-current opacity-0 ui-motion enabled:hover:bg-current/15 enabled:active:scale-90 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 disabled:op-40"
              :class="activeId === terminal.id && 'pointer-events-auto opacity-100'"
              @click="hangup(terminal.id)"
            ><X :size="13" aria-hidden="true" /></button>
          </div>
          <template #menu>
            <UiMenuItem :icon="Plus" :disabled="readOnly || creating" data-terminal-tab-action="new" @select="create()">{{ t("terminal.newTab") }}</UiMenuItem>
            <UiMenuItem v-if="activeId === terminal.id && broken()" :icon="RefreshCw" data-terminal-tab-action="reconnect" @select="reconnect">{{ t("terminal.reconnect") }}</UiMenuItem>
            <UiMenuItem v-if="terminal.cwd" :icon="Copy" data-terminal-tab-action="copy-cwd" @select="copyClipboardText(terminal.cwd)">{{ t("contextMenu.copyDirectory") }}</UiMenuItem>
            <UiMenuSeparator />
            <UiMenuItem :icon="X" :disabled="readOnly || terminal.kind === 'acp' || closing.has(terminal.id)" data-terminal-tab-action="close" @select="hangup(terminal.id)">{{ t("contextMenu.closeTab") }}</UiMenuItem>
            <UiMenuItem inset :disabled="!hasOtherClosableTabs(terminal.id)" data-terminal-tab-action="close-others" @select="hangupOthers(terminal.id)">{{ t("contextMenu.closeOtherTabs") }}</UiMenuItem>
          </template>
        </UiContextMenu>
        </TabsList>
      </div>
      <button
        type="button"
        :aria-label="t('terminal.newTab')"
        :title="t('terminal.newTab')"
        :disabled="readOnly || creating"
        class="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text disabled:op-40"
        @click="create()"
      ><Plus :size="15" aria-hidden="true" /></button>
      <slot name="actions" />
    </div>
    <ErrorNotice v-if="error" class="m-2 shrink-0" :error="error" />
    <ErrorNotice v-if="closeError" class="m-2 shrink-0" :error="closeError" details-open />
    <TabsContent
      v-if="activeId && terminals.some(({ id }) => id === activeId)"
      :key="activeId"
      :value="activeId"
      class="flex min-h-0 flex-1 flex-col"
    ><LiveTerminal
      :key="`${activeId}:${attempt}`"
      :terminal-id="activeId"
      :read-only="readOnly || agentTerminal(activeId)"
      @connection="(state, label) => { connection = { state, label } }"
      @title="title => { store.titles[activeId!] = truncateGeneratedTitle(title) }"
    /></TabsContent>
    <div v-else class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-sm text-ui-text-muted">
      <p class="m-0">{{ t("terminal.empty") }}</p>
      <UiButton
        type="button"
        :disabled="readOnly || creating"
        @click="create()"
      >{{ t("terminal.newTab") }}</UiButton>
    </div>
  </TabsRoot>
</template>
