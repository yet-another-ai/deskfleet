<script setup lang="ts">
import { Globe, Grid3x3, MonitorPlay, Plus, SquareTerminal, X } from "@lucide/vue"
import { useElementSize, useLocalStorage, usePreferredReducedMotion } from "@vueuse/core"
import { computed, defineAsyncComponent, nextTick, provide, reactive, ref, useId, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { truncateGeneratedTitle } from "@deskfleet/protocol/titles"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useMobileViewportSwipe } from "../../composables/useMobileViewportSwipe.ts"
import { previewDefaultTitle } from "../../services/preview.ts"
import {
  findReusableWebPreview,
  formatWebPreviewTabTitle,
  isWebPreviewSupported,
  normalizeWebPreviewUrl,
  parseWebPreviewInput,
} from "../../services/web-preview.ts"
import { useLayoutStore, type ContentSessionWindowRequest } from "../../stores/layout.ts"
import { pendingPreviewLocate } from "../../stores/previews.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import ChangesPanel from "../details/ChangesPanel.vue"
import GithubPanel from "../details/GithubPanel.vue"
import GithubIcon from "../common/GithubIcon.vue"
import SessionDesktopPanel from "../desktop/SessionDesktopPanel.vue"
import SessionWebPreviewPanel from "../preview/SessionWebPreviewPanel.vue"
import SessionPreviewWindow from "../session/SessionPreviewWindow.vue"
import WindowToolbar from "./WindowToolbar.vue"
import MobileViewFrame from "./MobileViewFrame.vue"
import { windowHeaderActionsId, windowHeaderActionsTarget, windowHeaderActionsTargetKey } from "./windowHeaderActions.ts"
import { useWindowSurface, type WindowSurfaceProps } from "./useWindowSurface.ts"

interface StoredMobileWebPreview {
  id: string
  url: string | null
}

type MobileView =
  | { id: string; title: string; kind: "chat" | "changes" | "desktops" | "github" }
  | { id: string; title: string; kind: "terminal"; terminalId: string }
  | { id: string; title: string; kind: "preview"; request: ContentSessionWindowRequest }
  | { id: string; title: string; kind: "webPreview"; previewId: string; url: string | null }

function parseStoredMobileWebPreviews(raw: string): StoredMobileWebPreview[] {
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap(entry => {
      if (!entry || typeof entry !== "object") return []
      const { id, url } = entry as { id?: unknown; url?: unknown }
      return typeof id === "string" && id ? [{ id, url: normalizeWebPreviewUrl(url) }] : []
    })
  } catch {
    return []
  }
}

const props = defineProps<WindowSurfaceProps>()
const { t } = useI18n()
const platformClient = usePlatformClient()
const platform = platformClient.platform
const webPreviewAvailable = isWebPreviewSupported(platformClient)
const layout = useLayoutStore()
const terminals = useTerminalsStore()
const { sessionLocation: location, githubRepositories, storageKey, chatTitle } = useWindowSurface(props)
const SessionView = defineAsyncComponent(() => import("../../views/SessionView.vue"))
const WorkspaceEntryView = defineAsyncComponent(() => import("../../views/WorkspaceEntryView.vue"))
const TerminalShellWindow = defineAsyncComponent(() => import("../terminal/TerminalShellWindow.vue"))
const worktree = computed(() => location.value?.worktree)
const hasGithub = computed(() => !!githubRepositories.value?.length)
const surfaceKey = computed(() => storageKey.value ?? "__draft__")
const githubOpen = useLocalStorage(() => `deskfleet.mobile-github-tab:${surfaceKey.value}`, false)
const showGithubAction = computed(() => hasGithub.value && !githubOpen.value)
const hasOverviewActions = computed(() => showGithubAction.value || Boolean(props.sessionId && (worktree.value || webPreviewAvailable)))
const overviewActionClass =
  "ui-button min-h-11 w-full whitespace-normal wrap-break-word text-center @[40rem]/overview-actions:w-auto @[40rem]/overview-actions:flex-[1_1_11rem]"
const previews = ref<Extract<MobileView, { kind: "preview" }>[]>([])
const storedWebPreviews = useLocalStorage<StoredMobileWebPreview[]>(
  () => `deskfleet.mobile-web-previews:${props.sessionId ?? "__draft__"}`,
  [],
  { serializer: { read: parseStoredMobileWebPreviews, write: JSON.stringify } },
)
const webPreviewNavigationIds = reactive<Record<string, number>>({})
const activeId = ref("chat")
const visited = ref(new Set(["chat"]))
const overviewOpen = ref(false)
const busy = ref(false)
const error = ref<string>()
const mobileHeaderKey = `mobile-${useId()}`
const headerId = windowHeaderActionsId(mobileHeaderKey)
provide(windowHeaderActionsTargetKey, computed(() => windowHeaderActionsTarget(mobileHeaderKey)))

const webPreviewViews = computed<Extract<MobileView, { kind: "webPreview" }>[]>(() => {
  if (!props.sessionId || !webPreviewAvailable) return []
  return storedWebPreviews.value.map(entry => ({
    id: `web-preview:${entry.id}`,
    kind: "webPreview" as const,
    previewId: entry.id,
    url: entry.url,
    title: formatWebPreviewTabTitle(entry.url, t("webPreview.title")),
  }))
})

const views = computed<MobileView[]>(() => props.sessionId ? [
  { id: "chat", kind: "chat", title: chatTitle.value },
  { id: "changes", kind: "changes", title: t("panel.changes") },
  { id: "desktops", kind: "desktops", title: t("desktopOverview.title") },
  ...(hasGithub.value && githubOpen.value ? [{ id: "github", kind: "github" as const, title: t("githubSettings.title") }] : []),
  ...terminals.sessions.filter(shell => worktree.value && shell.worktreeId === worktree.value.id && shell.kind !== "acp").map((shell, index) => ({
    id: `terminal:${shell.id}`, kind: "terminal" as const, terminalId: shell.id,
    title: terminals.titles[shell.id]?.trim() || shell.title.trim() || t("terminal.tab", { number: index + 1 }),
  })),
  ...previews.value,
  ...webPreviewViews.value,
] : props.workspaceAgent ? [
  { id: "chat", kind: "chat", title: chatTitle.value },
  ...(hasGithub.value && githubOpen.value ? [{ id: "github", kind: "github" as const, title: t("githubSettings.title") }] : []),
  ...previews.value,
] : [{ id: "chat", kind: "chat", title: t("panel.chat") }])
const activeIndex = computed(() => Math.max(0, views.value.findIndex(view => view.id === activeId.value)))
const activeView = computed(() => views.value[activeIndex.value]!)

function reveal(index: number): void {
  const view = views.value[index]
  // A peek or overview must not start a terminal, a remote desktop, or a web preview connection.
  if (view && view.kind !== "terminal" && view.kind !== "desktops" && view.kind !== "webPreview") visited.value.add(view.id)
}
function select(index: number): void {
  const view = views.value[index]
  if (!view) return
  visited.value.add(view.id)
  if (overviewOpen.value || zooming.value) void transitionOverview(false, view.id)
  else activeId.value = view.id
}
function selectId(id: string): void { select(views.value.findIndex(view => view.id === id)) }
function openGithub(): void {
  githubOpen.value = true
  selectId("github")
}

watch(surfaceKey, () => {
  activeId.value = "chat"
  visited.value = new Set(["chat"])
  previews.value = []
  for (const key of Object.keys(webPreviewNavigationIds)) delete webPreviewNavigationIds[key]
  overviewOpen.value = false
})
watch(views, next => {
  if (!next.some(view => view.id === activeId.value)) { activeId.value = "chat"; reveal(0) }
})
watch(() => layout.sidebarOpen, open => { if (open && overviewOpen.value) void transitionOverview(false) })
watch(() => layout.detailsOpen, open => {
  if (open && props.sessionId) { layout.closeCompactPanel(); selectId("changes") }
})
watch(() => layout.sessionWindowRequest, request => {
  if (!request || (!props.sessionId && !props.workspaceAgent)) return
  if (request.kind === "webPreview") {
    if (props.sessionId) openWebPreviewForUrl(request.item.url, request.id)
    return
  }
  const title = request.kind === "resource"
    ? (request.item.title || request.item.request.uri.replace(/[?#].*$/u, "").split(/[\\/]/u).filter(Boolean).at(-1) || request.item.request.uri)
    : request.item.title || previewDefaultTitle(request.item.kind, t)
  const id = `preview:${request.id}`
  previews.value.push({ id, kind: "preview", title, request })
  selectId(id)
})
watch(pendingPreviewLocate, request => {
  if (request && (!request.sessionId || request.sessionId === props.sessionId)) selectId("chat")
}, { flush: "sync" })

if (!terminals.loaded) void terminals.refresh()
function updateWebPreviewUrl(previewId: string, url: string): void {
  const canonical = normalizeWebPreviewUrl(url)
  if (!storedWebPreviews.value.some(entry => entry.id === previewId && entry.url !== canonical)) return
  storedWebPreviews.value = storedWebPreviews.value.map(entry =>
    entry.id === previewId ? { id: previewId, url: canonical } : entry,
  )
}
function openWebPreviewForUrl(rawUrl: string, navigationId: number): void {
  const normalized = normalizeWebPreviewUrl(rawUrl)
  const target = normalized ? parseWebPreviewInput(normalized) : null
  if (!webPreviewAvailable || !normalized || !target) return
  const reusable = findReusableWebPreview(storedWebPreviews.value, entry => entry.url, target)
  const id = reusable?.id ?? crypto.randomUUID()
  webPreviewNavigationIds[id] = navigationId
  if (!reusable) storedWebPreviews.value = [...storedWebPreviews.value, { id, url: normalized }]
  else if (reusable.url !== normalized) {
    storedWebPreviews.value = storedWebPreviews.value.map(entry => entry.id === id ? { id, url: normalized } : entry)
  }
  selectId(`web-preview:${id}`)
}
function newWebPreview(): void {
  if (!webPreviewAvailable || busy.value) return
  const id = crypto.randomUUID()
  storedWebPreviews.value = [...storedWebPreviews.value, { id, url: null }]
  selectId(`web-preview:${id}`)
}
async function newTerminal(): Promise<void> {
  if (!worktree.value || busy.value) return
  busy.value = true
  error.value = undefined
  try {
    const shell = await terminals.create({ worktreeId: worktree.value.id })
    selectId(`terminal:${shell.id}`)
  } catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason) }
  finally { busy.value = false }
}
async function closeView(view: MobileView): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = undefined
  try {
    if (view.kind === "terminal") await terminals.hangup(view.terminalId)
    else if (view.kind === "github") githubOpen.value = false
    else if (view.kind === "preview") previews.value = previews.value.filter(preview => preview.id !== view.id)
    else if (view.kind === "webPreview") {
      storedWebPreviews.value = storedWebPreviews.value.filter(entry => entry.id !== view.previewId)
      delete webPreviewNavigationIds[view.previewId]
      visited.value.delete(view.id)
    }
  } catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason) }
  finally { busy.value = false }
}
function toggleOverview(event: MouseEvent): void {
  layout.closeCompactPanel()
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
  void transitionOverview(!overviewOpen.value)
}

const viewport = useTemplateRef<HTMLElement>("viewport")
const scroller = useTemplateRef<HTMLElement>("scroller")
const stage = useTemplateRef<HTMLElement>("stage")
const { width: rawViewportWidth, height: rawViewportHeight } = useElementSize(viewport)
const viewportWidth = computed(() => Number.isFinite(rawViewportWidth.value) ? rawViewportWidth.value : 0)
const viewportHeight = computed(() => Number.isFinite(rawViewportHeight.value) ? rawViewportHeight.value : 0)
const reducedMotion = usePreferredReducedMotion()
const surfaceMotion = reactive<Record<string, boolean>>({})
const zooming = computed(() => views.value.some(view => surfaceMotion[view.id]))
const settlingOverview = ref(false)
const pagerMode = computed(() => !overviewOpen.value && !zooming.value && !settlingOverview.value)
const scrollOrigin = ref(0)
const scrollOriginX = ref(0)
const cardWidth = computed(() => Math.max(0, (viewportWidth.value - 56) / 3))
const cardScale = computed(() => viewportWidth.value > 0 ? cardWidth.value / viewportWidth.value : 1)
const rowHeight = computed(() => viewportHeight.value * cardScale.value + 52)
const gridHeight = computed(() => Math.ceil(views.value.length / 3) * rowHeight.value + 16)
let overviewRevision = 0

watch(zooming, (isZooming, wasZooming) => {
  if (wasZooming && !isZooming && !overviewOpen.value && settlingOverview.value) {
    settlingOverview.value = false
  }
})

// Every live surface owns its spring. Reversing this transition only changes
// the target, including while the overview has been scrolled.
async function transitionOverview(open: boolean, selectedId = activeId.value): Promise<void> {
  const revision = ++overviewRevision
  const previousScroll = scroller.value?.scrollTop ?? 0
  const previousScrollLeft = pagerMode.value ? (scroller.value?.scrollLeft ?? activeIndex.value * viewportWidth.value) : 0
  if (!open && document.activeElement && stage.value?.contains(document.activeElement)) {
    viewport.value?.parentElement?.querySelector<HTMLButtonElement>("[data-open-overview]")?.focus({ preventScroll: true })
  }
  activeId.value = selectedId
  if (open) {
    settlingOverview.value = false
    if (previousScrollLeft) scrollOriginX.value -= previousScrollLeft
  } else {
    settlingOverview.value = reducedMotion.value !== "reduce"
  }
  overviewOpen.value = open
  const nextScroll = open ? Math.floor(activeIndex.value / 3) * rowHeight.value : 0
  if (open) views.value.forEach((_, index) => reveal(index))
  await nextTick()
  if (revision !== overviewRevision || !scroller.value) return
  scroller.value.scrollLeft = pagerMode.value ? activeIndex.value * viewportWidth.value : 0
  scroller.value.scrollTop = nextScroll
  // Use the browser-clamped scroll offset after the new layout is present.
  scrollOrigin.value += scroller.value.scrollTop - previousScroll
  if (!open && !zooming.value) settlingOverview.value = false
}
function dismissOverview(): void {
  if (overviewOpen.value) {
    void transitionOverview(false)
    viewport.value?.parentElement?.querySelector<HTMLButtonElement>("[data-open-overview]")?.focus({ preventScroll: true })
  }
}
const { scrolling } = useMobileViewportSwipe({
  scroller,
  width: () => viewportWidth.value,
  index: () => activeIndex.value,
  count: () => views.value.length,
  enabled: () => pagerMode.value && !layout.sidebarOpen,
  reducedMotion: () => reducedMotion.value === "reduce",
  select, reveal,
})
</script>

<template>
  <main data-mobile-windows class="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-ui-canvas" @keydown.esc="dismissOverview">
    <header class="box-content flex h-12 shrink-0 items-center gap-2 px-3" :class="{ 'titlebar-overlay-inset': platform === 'win32' || platform === 'linux' }">
      <WindowToolbar :history="false" />
      <h1 class="m-0 min-w-0 flex-1 truncate text-sm font-medium">{{ overviewOpen ? t('mobileViews.overview') : activeView.title }}</h1>
      <div :id="headerId" v-show="activeId === 'chat' && !overviewOpen" />
      <UiButton v-if="sessionId || (workspaceAgent && (views.length > 1 || hasGithub))" variant="ghost" size="icon" :label="overviewOpen ? t('common.close') : t('mobileViews.overview')" :aria-expanded="overviewOpen" data-open-overview @click="toggleOverview"><component :is="overviewOpen ? X : Grid3x3" :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
    </header>
    <ErrorNotice v-if="error" :error="error" />
    <div ref="viewport" data-mobile-viewport class="relative min-h-0 flex-1 overflow-hidden" :class="{ dragging: scrolling, zooming }">
      <div
        ref="scroller"
        data-mobile-pager
        class="mobile-pager-scroller absolute inset-0 overscroll-contain"
        :class="overviewOpen ? 'overflow-x-hidden overflow-y-auto' : pagerMode ? 'mobile-pager-native overflow-x-auto overflow-y-hidden' : 'overflow-clip'"
        :data-view-overview="overviewOpen ? '' : undefined"
      >
        <div
          ref="stage"
          class="relative"
          :style="{
            width: pagerMode && viewportWidth > 0 ? `${views.length * viewportWidth}px` : '100%',
            height: overviewOpen ? 'auto' : `${viewportHeight}px`,
            minHeight: overviewOpen ? `${gridHeight}px` : '0px',
            paddingTop: overviewOpen ? `${gridHeight}px` : '0px',
          }"
        >
          <div v-if="pagerMode" class="pointer-events-none absolute inset-0 flex" aria-hidden="true">
            <div v-for="view in views" :key="view.id" class="mobile-snap-slot h-full shrink-0" :style="{ width: viewportWidth > 0 ? `${viewportWidth}px` : '100%' }" />
          </div>
          <MobileViewFrame v-for="(view, index) in views" :key="view.id" :data-mobile-view="view.id" :aria-hidden="!overviewOpen && view.id !== activeId" :title="view.title" :active="view.id === activeId" :preview="overviewOpen" :source-width="viewportWidth" :source-height="viewportHeight" :x="overviewOpen ? 16 + (index % 3) * (cardWidth + 12) : pagerMode ? index * viewportWidth : (index - activeIndex) * viewportWidth" :y="overviewOpen ? 48 + Math.floor(index / 3) * rowHeight : 0" :scale="overviewOpen ? cardScale : 1" :closable="view.kind === 'terminal' || view.kind === 'preview' || view.kind === 'github' || view.kind === 'webPreview'" :busy="busy" :direct="pagerMode" :scroll-origin="scrollOrigin" :scroll-origin-x="scrollOriginX" @motion="surfaceMotion[view.id] = $event" @select="select(index)" @close="closeView(view)">
            <template v-if="visited.has(view.id)">
              <WorkspaceEntryView v-if="view.kind === 'chat' && workspaceAgent" :workspace-id="workspaceId" />
              <SessionView v-else-if="view.kind === 'chat'" :session-id="sessionId" />
              <ChangesPanel v-else-if="view.kind === 'changes'" windowed standalone />
              <GithubPanel v-else-if="(sessionId || (workspaceAgent && workspaceId)) && view.kind === 'github'" :session-id="sessionId" :workspace-id="workspaceId" @insert="selectId('chat')" />
              <SessionDesktopPanel v-else-if="sessionId && view.kind === 'desktops'" :session-id="sessionId" :active="activeId === view.id && !overviewOpen && !zooming && !layout.sidebarOpen" class="h-full" />
              <TerminalShellWindow v-else-if="view.kind === 'terminal'" :terminal-id="view.terminalId" @title="terminals.titles[view.terminalId] = truncateGeneratedTitle($event)" />
              <SessionPreviewWindow v-else-if="view.kind === 'preview'" :request="view.request" />
              <SessionWebPreviewPanel v-else-if="sessionId && view.kind === 'webPreview'" :session-id="sessionId" :initial-url="view.url" :navigation-id="webPreviewNavigationIds[view.previewId]" class="h-full" @change="updateWebPreviewUrl(view.previewId, $event)" />
            </template>
            <div v-else-if="view.kind === 'terminal'" data-unopened-terminal class="flex h-full flex-col items-center justify-center gap-6 px-8 text-center text-ui-text-muted">
              <SquareTerminal :size="80" :stroke-width="1.25" aria-hidden="true" />
              <span class="text-4xl">{{ t('mobileViews.openTerminal') }}</span>
            </div>
            <div v-else-if="view.kind === 'desktops'" data-unopened-desktops class="flex h-full flex-col items-center justify-center gap-6 px-8 text-center text-ui-text-muted">
              <MonitorPlay :size="80" :stroke-width="1.25" aria-hidden="true" />
              <span class="text-4xl">{{ t('desktopOverview.title') }}</span>
            </div>
            <div v-else-if="view.kind === 'webPreview'" data-unopened-web-preview class="flex h-full flex-col items-center justify-center gap-6 px-8 text-center text-ui-text-muted">
              <Globe :size="80" :stroke-width="1.25" aria-hidden="true" />
              <span class="text-4xl">{{ view.title }}</span>
            </div>
          </MobileViewFrame>
          <div v-if="overviewOpen && hasOverviewActions" class="[container:overview-actions/inline-size]">
            <div data-overview-actions class="flex flex-col gap-2 px-4 pb-[calc(1.25rem+var(--safe-area-bottom,0px))] @[40rem]/overview-actions:flex-row @[40rem]/overview-actions:flex-wrap @[40rem]/overview-actions:[flex-wrap:balance]">
              <button v-if="showGithubAction" type="button" :class="overviewActionClass" @click="openGithub"><GithubIcon :size="16" />{{ t('githubPanel.addTab') }}</button>
              <button v-if="sessionId && worktree" type="button" :disabled="busy" :class="`${overviewActionClass} disabled:op-40`" @click="newTerminal"><Plus :size="18" class="shrink-0" aria-hidden="true" />{{ t('terminal.new') }}</button>
              <button v-if="sessionId && webPreviewAvailable" type="button" :disabled="busy" data-new-web-preview :class="`${overviewActionClass} disabled:op-40`" @click="newWebPreview"><Globe :size="18" class="shrink-0" aria-hidden="true" />{{ t('webPreview.new') }}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </main>
</template>

<style scoped>
.mobile-pager-native {
  scroll-snap-type: x mandatory;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
}
.mobile-pager-native::-webkit-scrollbar {
  display: none;
}
.mobile-snap-slot {
  scroll-snap-align: start;
  scroll-snap-stop: always;
}
</style>
