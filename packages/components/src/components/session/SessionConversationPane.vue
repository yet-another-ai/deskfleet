<script setup lang="ts">
import { ArrowDown, X } from "@lucide/vue"
import { useElementSize, useEventListener, useResizeObserver, useScroll, useSwipe, useTimeoutFn, watchImmediate } from "@vueuse/core"
import { computed, nextTick, onBeforeUnmount, onScopeDispose, provide, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { useRoute } from "vue-router"
import { useOptionalMachineClient, usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useNativeSelectionMenu } from "../../composables/useNativeSelectionMenu.ts"
import { useScrollFade } from "../../composables/useScrollFade.ts"
import { useConversationHistory, type ConversationHistory } from "../../composables/useConversationHistory.ts"
import { useSessionSearch } from "../../composables/useSessionSearch.ts"
import { useUiShell } from "../../core/container.ts"
import { conversationReadingKey, useConversationReadingStore } from "../../stores/conversation-reading.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { closeFocusedPreview, focusedPreviewFromRoute, pendingPreviewLocate, performPreviewLocateDom } from "../../stores/previews.ts"
import { sessionConversationLinkKey } from "../../services/preview.ts"
import { scrollSpring, type SpringScroll } from "../../services/spring-scroll.ts"
import { findActiveComposer, isEditableTextTarget, quoteTextIntoComposer, readSelectionInsideContent } from "../../services/session-selection.ts"
import FocusOverlay from "../common/FocusOverlay.vue"
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import UiSearchBar from "../common/UiSearchBar.vue"
import WindowToolbar from "../chrome/WindowToolbar.vue"
import PreviewViewer from "./PreviewViewer.vue"
import ReadingSpotlight from "./ReadingSpotlight.vue"
import SessionPaneContextMenu from "./SessionPaneContextMenu.vue"

const props = withDefaults(defineProps<{
  /** Reading progress is scoped to the owner of the conversation. */
  readingId: string
  /** Used by preview navigation for machine Sessions. */
  sessionId?: string
  loading?: boolean
  ready?: boolean
  revision?: unknown
  history?: ConversationHistory
  showComposer?: boolean
  composerActive?: boolean
  sidebar?: boolean
  /** Pixels from the bottom that still count as anchored to the latest content. */
  bottomThreshold?: number
  /** Pause automatic bottom-following and reading-position persistence (e.g. during filtered ticket focus). */
  pauseFollow?: boolean
}>(), { sidebar: true, bottomThreshold: 0, pauseFollow: false })
const emit = defineEmits<{ scroll: [] }>()
const { t } = useI18n()
const route = useRoute()
const platformClient = usePlatformClient()
const { platform } = platformClient
const machineClient = useOptionalMachineClient()
const uiShell = useUiShell()
const fleet = machineClient ? useFleetStore() : undefined
const layout = useLayoutStore()
const conversationLinkScope = computed(() => {
  if (!fleet) return undefined
  const localScope =
    route.name === "session"
      ? props.sessionId
      : route.name === "workspace-agent"
        ? (props.sessionId ?? (props.readingId || undefined))
        : undefined
  if (!localScope) return undefined
  return JSON.stringify([fleet.catalog?.teamId ?? "", fleet.targetId, String(route.name), localScope])
})
provide(sessionConversationLinkKey, (rawUrl: string): boolean => {
  const scopeKey = conversationLinkScope.value
  if (!scopeKey) return false
  const sessionId = props.sessionId
  return uiShell.state.customWindows.value.some(win => {
    const handler = win.conversationLink
    return Boolean(handler && handler.canHandle(rawUrl) && handler.onIntercept({ href: rawUrl, scopeKey, sessionId }))
  })
})
const toolbarLeftInset = computed(() => platform === "darwin" && !layout.sidebarOpen ? "pl-20" : "pl-2")
const reading = useConversationReadingStore()
provide(conversationReadingKey, () => reading.session(props.readingId))
const pane = useTemplateRef<HTMLElement>("pane")
const searchBar = useTemplateRef<InstanceType<typeof UiSearchBar>>("searchBar")
const scrollArea = useTemplateRef<InstanceType<typeof UiScrollArea>>("scrollArea")
const scroller = computed(() => scrollArea.value?.viewportElement ?? undefined)
const { top: showTopFade } = useScrollFade(scroller, { fade: "top" })
const content = useTemplateRef<HTMLElement>("content")
const overlay = useTemplateRef<HTMLElement>("overlay")
const { height: overlayHeight } = useElementSize(overlay, { width: 0, height: 140 }, { box: "border-box" })
const followBottom = ref(true)
const navigation = useConversationHistory(() => props.history, scroller, followBottom, () => saveReading(props.readingId))
const showPaging = ref(false)
const pagingDelay = useTimeoutFn(() => { showPaging.value = true }, 300, { immediate: false })
watchImmediate(() => props.history?.view.paging, paging => {
  pagingDelay.stop()
  showPaging.value = false
  if (paging) pagingDelay.start()
})
const awaitingHistory = computed(() => !!props.loading || !!props.history?.view.syncing)
const activeEntry = ref<string>()
const focusedEntry = computed(() => typeof route.query.entry === "string" && route.query.entry ? route.query.entry : undefined)
const focusedPreview = computed(() => {
  const preview = focusedPreviewFromRoute(route, uiShell)
  if (!preview) return undefined
  return props.sessionId
    ? { ...preview, source: { ...preview.source, sessionId: preview.source?.sessionId ?? props.sessionId } }
    : preview
})
const pendingLocate = computed(() => {
  const target = pendingPreviewLocate.value
  return target?.sessionId && target.sessionId !== props.sessionId ? null : target
})
let locatedEntry: string | undefined
let entryHighlightTimer: ReturnType<typeof setTimeout> | undefined
let restoringScroll = false
let readingDeferredForLocate = false
let followTop: number | undefined
let followHeight = 0
let followingSpring: SpringScroll | undefined
onScopeDispose(() => {
  clearTimeout(entryHighlightTimer)
  cancelSpring()
})

function saveReading(id: string): void {
  if (scroller.value?.isConnected && !restoringScroll && !readingDeferredForLocate && !props.pauseFollow) {
    const anchor = followBottom.value ? undefined : id === props.readingId ? navigation.capture() : reading.session(id).scroll?.anchor
    reading.session(id).scroll = { top: scroller.value.scrollTop, bottom: followBottom.value, anchor }
  }
}
onBeforeUnmount(() => saveReading(props.readingId))
const { arrivedState, directions } = useScroll(scroller, {
  offset: { bottom: props.bottomThreshold },
  onScroll() {
    const requested = followTop
    followTop = undefined
    if (restoringScroll || followingSpring) return
    if (!props.pauseFollow) {
      // Completing a streamed answer can briefly shrink the transcript
      // and clamp our write before the scroll event arrives. A gesture
      // clears the pending write, so the reader can always leave the tail.
      const reflow = props.history && followBottom.value && requested !== undefined && followHeight !== scroller.value?.scrollHeight
      const direction = reflow ? "layout" : navigation.scrollDirection(directions.top ? "earlier" : directions.bottom ? "later" : undefined, requested)
      // Initial row measurements can move the viewport before the first
      // resize callback. They must not detach a reader following the tail.
      if (direction === "layout") {
        if (!arrivedState.bottom) followLatest()
      } else {
        readingDeferredForLocate = false
        followBottom.value = arrivedState.bottom && !props.history?.view.hasLater
      }
      saveReading(props.readingId)
      if (direction === "earlier" && !followBottom.value) navigation.edge("earlier")
      if (direction === "later") navigation.edge("later")
    }
    updateOutline()
    emit("scroll")
  },
})

useEventListener(pane, ["wheel", "keydown", "pointerdown"], () => {
  if (props.history) followTop = undefined
}, { capture: true, passive: true })

// Native scrolling cannot report an outward gesture at an edge, including
// either direction on a short page of collapsed tools.
function pageOutward(direction: "earlier" | "later", event: Event) {
  search.interruptNavigation()
  if (!props.history || restoringScroll || followingSpring || props.pauseFollow || event.defaultPrevented) return
  return navigation.edge(direction, event)
}
useEventListener(scroller, "wheel", event => {
  if (event.ctrlKey || event.shiftKey || !event.deltaY) return
  pageOutward(event.deltaY < 0 ? "earlier" : "later", event)
}, { passive: true })
useEventListener(scroller, "keydown", event => {
  if (event.target !== scroller.value || event.ctrlKey || event.metaKey || event.altKey || (event.shiftKey && event.key !== " ")) return
  const key = event.key === " " ? (event.shiftKey ? "PageUp" : "PageDown") : event.key
  const earlier = ["ArrowUp", "PageUp", "Home"].includes(key)
  if (!earlier && !["ArrowDown", "PageDown", "End"].includes(key)) return
  if (pageOutward(earlier ? "earlier" : "later", event)) event.preventDefault()
})
let swipeStart: number | undefined
useSwipe(scroller, {
  onSwipeStart(event) {
    swipeStart = isEditableTextTarget(event.target) || readSelectionInsideContent(scroller.value) ? undefined : scroller.value?.scrollTop
  },
  onSwipeEnd(event, direction) {
    // A swipe that moved the pane already went through the scroll handler.
    if (event.type !== "touchend" || event.touches.length || swipeStart === undefined
      || scroller.value?.scrollTop !== swipeStart || readSelectionInsideContent(scroller.value)) return
    if (direction === "up" || direction === "down") pageOutward(direction === "down" ? "earlier" : "later", event)
  },
})

function cancelSpring(): void {
  followingSpring?.cancel()
  followingSpring = undefined
}

function followSpringToBottom(el: HTMLElement): void {
  const spring = scrollSpring(el, el.scrollHeight)
  followingSpring = spring
  void spring.finished.then(completed => {
    if (followingSpring !== spring) return
    followingSpring = undefined
    if (!completed && el.isConnected && !props.pauseFollow) followBottom.value = arrivedState.bottom
    saveReading(props.readingId)
    updateOutline()
    emit("scroll")
  })
}

async function scrollToBottom() {
  search.interruptNavigation()
  const id = props.readingId
  if (props.history && !await navigation.page("latest")) return
  if (id !== props.readingId) return
  followBottom.value = true
  saveReading(props.readingId)
  if (scroller.value) followSpringToBottom(scroller.value)
}

function outlineEntries(): HTMLElement[] {
  return [...scroller.value?.querySelectorAll<HTMLElement>("li.ui-conversation-input[data-conversation-entry]") ?? []]
}

function updateOutline(): void {
  const el = scroller.value
  if (!el) return
  const threshold = el.getBoundingClientRect().top + 80
  if (props.history) {
    activeEntry.value = navigation.inputAt(followBottom.value ? Infinity : threshold)
    return
  }
  const entries = outlineEntries()
  if (!entries.length) return
  const current = followBottom.value ? entries.at(-1) : entries.findLast(item => item.getBoundingClientRect().top <= threshold) ?? entries[0]
  activeEntry.value = current?.dataset.conversationEntry
}

async function locateEntry(id: string) {
  search.interruptNavigation()
  followBottom.value = false
  await navigation.locate(id)
  const target = outlineEntries().find(item => item.dataset.conversationEntry === id)
  if (!target) return
  target.scrollIntoView({ block: "start", behavior: "instant" })
  activeEntry.value = id
}

function writeBottom(el: HTMLElement) {
  const before = el.scrollTop
  el.scrollTo({ top: el.scrollHeight })
  if (before === el.scrollTop) return
  // Chrome can coalesce both writes into one scroll event. Only a virtual
  // adjustment made after this write can supersede the new bottom.
  navigation.discardVirtualTop()
  followTop = el.scrollTop
  followHeight = el.scrollHeight
}

function restoreReading() {
  if (!restoringScroll || props.loading || !scroller.value) return
  if (!focusedEntry.value && !pendingLocate.value) {
    const saved = reading.session(props.readingId).scroll
    if (saved?.anchor && !saved.bottom) {
      // A cached preview can paint before the journal accepts page requests.
      if (awaitingHistory.value) return
      const id = props.readingId
      restoringScroll = false
      void navigation.restore(saved.anchor).then(() => {
        if (id === props.readingId) updateOutline()
      })
      return
    }
    if (!saved || saved.bottom) writeBottom(scroller.value)
    else scroller.value.scrollTo({ top: saved.top })
  }
  restoringScroll = false
  updateOutline()
}

watchImmediate(() => props.readingId, (id, previous) => {
  if (previous) saveReading(previous)
  cancelSpring()
  restoringScroll = true
  followTop = undefined
  activeEntry.value = undefined
  locatedEntry = undefined
  readingDeferredForLocate = !focusedEntry.value && !!pendingLocate.value
  followBottom.value = !focusedEntry.value && !pendingLocate.value
  const saved = reading.session(id).scroll
  if (saved && !focusedEntry.value && !pendingLocate.value) followBottom.value = saved.bottom
  void nextTick(() => { if (props.readingId === id) restoreReading() })
})
watch(pendingLocate, (target, previous) => {
  if (target && restoringScroll && !focusedEntry.value) readingDeferredForLocate = true
  if (target || !readingDeferredForLocate) return
  readingDeferredForLocate = false
  // A successful locate owns the scroll. Cancellation resumes the initial reading restore.
  restoringScroll = !previous?.located && !focusedEntry.value
  if (restoringScroll) {
    followBottom.value = reading.session(props.readingId).scroll?.bottom ?? true
    restoreReading()
  }
}, { flush: "sync" })
// Reconnecting across a trim can leave a gap after the displayed
// range without firing a scroll event. Make the jump to latest available.
watch(() => !!props.history?.view.hasLater, hasLater => {
  if (!hasLater || !followBottom.value) return
  followBottom.value = false
  followTop = undefined
  saveReading(props.readingId)
}, { flush: "post" })
function followLatest() {
  const el = scroller.value
  if (!el || restoringScroll || props.loading || props.history?.view.hasLater || props.pauseFollow || !followBottom.value || pendingLocate.value) return
  if (followingSpring) followSpringToBottom(el)
  else writeBottom(el)
}
// Realizing history rows and loading their media can resize the transcript between revisions.
useResizeObserver([content, scroller], () => {
  navigation.measureEdge()
  followLatest()
})
watch([() => props.revision, () => props.loading, awaitingHistory], () => {
  if (restoringScroll) restoreReading()
  else followLatest()
  if (followBottom.value || !activeEntry.value) updateOutline()
}, { flush: "post" })
watch([focusedEntry, () => props.readingId, awaitingHistory, () => props.revision], async ([entry, id, loading]) => {
  if (!entry) { locatedEntry = undefined; return }
  const key = `${id}:${entry}`
  if (locatedEntry === key) return
  followBottom.value = false
  if (loading) return
  await nextTick()
  await navigation.locate(entry)
  if (props.readingId !== id || focusedEntry.value !== entry) return
  const target = [...scroller.value?.querySelectorAll<HTMLElement>("[data-conversation-entry]") ?? []].find(item => item.dataset.conversationEntry === entry)
  if (!target) return
  locatedEntry = key
  clearTimeout(entryHighlightTimer)
  for (const previous of scroller.value?.querySelectorAll<HTMLElement>("[data-conversation-located]") ?? []) delete previous.dataset.conversationLocated
  target.dataset.conversationLocated = "true"
  target.scrollIntoView({ block: "center", behavior: "instant" })
  entryHighlightTimer = setTimeout(() => { delete target.dataset.conversationLocated }, 2000)
}, { immediate: true, flush: "post" })
watch([pendingLocate, awaitingHistory, () => props.revision, focusedPreview], async ([target, loading, , preview]) => {
  if (!target || loading || preview) return
  const active = () => pendingLocate.value === target && !focusedPreview.value
  followBottom.value = false
  await nextTick()
  if (!active() || performPreviewLocateDom(target)) return
  await navigation.locate(target.entryId, target.content.startsWith("blob:") && target.itemId ? target.itemId : target.content, active)
  if (active()) performPreviewLocateDom(target)
}, { flush: "post" })
let searchReturnFocus: HTMLElement | undefined
const search = useSessionSearch({
  pane, content, scroller,
  history: navigation.searchHistory, revealMatch: navigation.revealMatch,
  readingId: () => props.readingId, revision: () => props.revision, loading: () => awaitingHistory.value,
  disabled: () => !!focusedPreview.value, onBeforeNavigate: () => { followBottom.value = false },
  expandDisclosure: key => { reading.session(props.readingId).disclosures[key] = true },
  focusSearchInput: () => {
    const active = document.activeElement
    if (active instanceof HTMLElement && !active.closest("[data-session-search-bar]")) searchReturnFocus = active
    void searchBar.value?.focusInput()
  },
  rowHeights: () => reading.session(props.readingId).rowHeights,
})

function closePaneSearch(): void {
  search.closeSearch()
  const target = searchReturnFocus
  searchReturnFocus = undefined
  if (target?.isConnected) target.focus({ preventScroll: true })
}

function quoteSelection(selectedText?: string): boolean {
  const text = selectedText ?? readSelectionInsideContent(content.value)
  if (!text) return false
  return quoteTextIntoComposer(findActiveComposer(pane.value), text)
}

useNativeSelectionMenu({
  pane,
  content,
  disabled: () => !props.ready || !!props.loading || !!focusedPreview.value,
  composerActive: () => Boolean(props.showComposer && props.composerActive),
  onSearch: initialQuery => search.openSearch(initialQuery),
  onQuote: selectedText => { quoteSelection(selectedText) },
})

defineExpose({
  viewport: scroller,
  content,
  followBottom,
  scrollToBottom,
  cancelSpring,
  followLatest,
  openSearch: search.openSearch,
  closeSearch: closePaneSearch,
  registerTranscript: search.registerTranscript,
  quoteSelection,
})
</script>

<template>
  <div ref="pane" data-session-conversation-pane class="relative flex min-h-0 min-w-0 flex-1">
    <SessionPaneContextMenu
      :get-content-element="() => content ?? undefined"
      :get-pane-element="() => pane ?? undefined"
      :can-scroll-to-bottom="ready && !loading && !followBottom"
      @search="search.openSearch"
      @scroll-to-bottom="scrollToBottom"
    >
      <UiScrollArea
        ref="scrollArea"
        :fade="false"
        :type="search.markers.value.length ? 'always' : 'auto'"
        class="min-h-0 min-w-0 flex-1"
        content-class="flex min-h-full flex-col"
        data-session-scroll-area
        :viewport-attrs="{ 'data-session-scroll-viewport': '' }"
      >
        <div aria-hidden="true" class="pointer-events-none sticky top-0 z-16 -mb-3 h-3 bg-ui-canvas" />
        <div aria-hidden="true" class="pointer-events-none sticky top-3 z-2 -mb-6 h-6 op-0 ui-motion data-[scrolled=true]:op-100 [background:linear-gradient(to_bottom,var(--ui-color-canvas),transparent)]" :data-scrolled="showTopFade ? 'true' : undefined" />
        <div ref="content" class="mx-auto flex min-h-full w-full max-w-3xl flex-1 flex-col px-6 pt-6" :class="layout.compact && $slots.outline && 'pl-10'" :style="{ paddingBottom: `${overlayHeight + 24}px` }">
          <slot :focused-entry="focusedEntry" />
        </div>
      </UiScrollArea>
      <div
        v-if="search.markers.value.length"
        data-session-search-markers
        aria-hidden="true"
        class="pointer-events-none absolute inset-y-0 right-0 z-[18] w-2.5 border-l border-ui-border/80 bg-ui-sidebar/75 py-1.5"
      >
        <div class="relative h-full w-full">
          <span
            v-for="(marker, index) in search.markers.value"
            :key="index"
            data-session-search-marker
            :data-active="marker.active ? 'true' : undefined"
            class="absolute -translate-y-1/2 rounded-[0.5px]"
            :class="marker.active ? 'inset-x-0 z-10 h-[3px] bg-[var(--ui-search-active-bg)] shadow-[0_0_0_1px_var(--ui-color-canvas)]' : 'inset-x-[1px] h-[3px] [background:color-mix(in_srgb,var(--ui-search-match-bg)_55%,var(--ui-color-warning))] [box-shadow:inset_0_0_0_0.5px_color-mix(in_srgb,var(--ui-color-warning)_75%,transparent)]'"
            :style="{ top: `${marker.position}%` }"
          />
        </div>
      </div>
      <div v-if="history?.view.pageError || showPaging" role="status"
        class="absolute left-1/2 top-4 z-20 flex max-w-[85%] -translate-x-1/2 items-center gap-2 rounded-md border border-ui-border bg-ui-surface px-3 py-1.5 text-xs text-ui-text shadow-ui-popover">
        <template v-if="history?.view.pageError">
          {{ history.view.pageError.message }}
          <button class="shrink-0 text-ui-accent" type="button" @click="navigation.retry()">{{ t("errors.retry") }}</button>
        </template>
        <template v-else>{{ t("agent.loadingHistory") }}</template>
      </div>
      <ReadingSpotlight />
      <UiSearchBar
        ref="searchBar" data-session-search-bar class="absolute right-4 top-3 z-20" style="max-width: calc(100% - 2rem)"
        v-model:query="search.query.value" v-model:case-sensitive="search.caseSensitive.value" v-model:whole-word="search.wholeWord.value" v-model:regex="search.regex.value"
        :open="search.open.value" :label="t('agent.searchLabel')" :placeholder="t('agent.searchPlaceholder')" :pending="search.pending.value" :error="search.error.value"
        :match-count="search.result.value.matches.length" :active-index="search.activeIndex.value" :invalid-regex="search.result.value.invalidRegex" :capped="search.result.value.capped"
        @next="search.next()" @previous="search.previous()" @close="closePaneSearch()"
      />
      <slot v-if="!loading" name="outline" :active-entry="activeEntry" :locate-entry="locateEntry" />
      <div v-if="ready && !loading && !followBottom" class="pointer-events-none absolute inset-x-0 z-20 flex justify-center" :style="{ bottom: `${overlayHeight + 8}px` }">
        <div class="relative mx-auto flex w-full max-w-3xl justify-end px-6">
          <UiButton type="button" size="icon" class="pointer-events-auto h-8 w-8 rounded-full border border-ui-border bg-ui-surface text-ui-text shadow-ui-popover" :label="t('agent.scrollToBottom')" data-scroll-to-bottom @click="scrollToBottom">
            <ArrowDown :size="16" :stroke-width="1.75" aria-hidden="true" />
          </UiButton>
        </div>
      </div>
      <div v-if="showComposer" ref="overlay" class="pointer-events-none absolute inset-x-0 bottom-0 z-10 print:hidden">
        <div class="pointer-events-auto relative mx-auto flex w-full max-w-3xl flex-col bg-ui-canvas">
          <div aria-hidden="true" class="pointer-events-none absolute inset-x-0 -top-6 h-6 [background:linear-gradient(to_bottom,transparent,var(--ui-color-canvas))]" />
          <div class="flex w-full shrink-0 flex-col gap-2 px-6 empty:hidden" :class="composerActive ? 'pb-2' : 'pb-5'">
            <slot name="notices" />
          </div>
          <slot name="composer" />
        </div>
      </div>
    </SessionPaneContextMenu>
    <FocusOverlay :content="focusedPreview" data-preview-focus-view class="absolute inset-0 z-20 flex flex-col bg-ui-canvas" @after-leave="performPreviewLocateDom()" @dismiss="closeFocusedPreview()" v-slot="{ content }">
      <div class="app-drag flex h-9 shrink-0 items-center pr-[var(--window-controls-width,0px)]" :class="toolbarLeftInset">
        <WindowToolbar :sidebar="sidebar" />
        <UiButton variant="ghost" size="sm" class="ml-auto mr-2" data-preview-action="close-focus" @click="closeFocusedPreview()">
          <X :size="15" aria-hidden="true" />{{ t("mermaid.backToConversation") }}
        </UiButton>
      </div>
      <PreviewViewer :key="content.content ?? content.text" v-bind="content" mode="focus" class="min-h-0 flex-1 rounded-none border-0" />
    </FocusOverlay>
    <template v-for="win in uiShell.state.customWindows.value" :key="`win-overlay:${win.id}`">
      <component :is="win.conversationLink.overlayComponent" v-if="win.conversationLink?.overlayComponent && conversationLinkScope" :scope-key="conversationLinkScope" :session-id="sessionId" />
    </template>
  </div>
</template>

<style>
@media screen {
  /* The live end and located rows need layout even when offscreen. */
  [data-session-conversation-pane] [data-conversation-measured]:not(.ui-conversation-pinned) {
    content-visibility: auto;
  }
}
@media print {
  [data-session-conversation-pane] [data-ui-scroll-area],
  [data-session-conversation-pane] .ui-scroll-mask,
  [data-session-conversation-pane] [data-session-scroll-viewport] {
    overflow: visible !important;
    max-height: none !important;
    mask-image: none !important;
  }
}
</style>
