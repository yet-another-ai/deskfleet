<script setup lang="ts">
import { Grid3x3, Plus, X } from "@lucide/vue"
import { useElementSize, usePreferredReducedMotion } from "@vueuse/core"
import { computed, nextTick, reactive, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { useMobileViewportSwipe } from "../../composables/useMobileViewportSwipe.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import MobileViewFrame from "./MobileViewFrame.vue"
import WindowToolbar from "./WindowToolbar.vue"
import type { WindowAction, WindowItem } from "./window-manager-types.ts"

const props = withDefaults(defineProps<{
  as?: "main" | "div"
  scopeKey?: string
  windows: WindowItem[]
  actions: WindowAction[]
  defaultActiveId?: string
  pendingActiveId?: string
  showOverviewButton?: boolean
  headerId: string
  headerActionsFor?: string
  error?: unknown
  onCloseWindow: (id: string) => Promise<void> | void
}>(), {
  as: "main",
  showOverviewButton: true,
})

const emit = defineEmits<{
  fulfilledRequest: []
}>()

const { t } = useI18n()
const platform = usePlatformClient().platform
const layout = useLayoutStore()

function resolveInitialId(): string {
  if (props.pendingActiveId && props.windows.some(item => item.id === props.pendingActiveId)) {
    emit("fulfilledRequest")
    return props.pendingActiveId
  }
  if (props.defaultActiveId && props.windows.some(item => item.id === props.defaultActiveId)) {
    return props.defaultActiveId
  }
  return props.windows[0]?.id ?? ""
}

const initialId = resolveInitialId()
const activeId = ref(initialId)
const visited = ref(new Set(initialId ? [initialId] : []))
const overviewOpen = ref(false)
const busy = ref(false)
const actionError = ref<string>()

const visibleActions = computed(() => props.actions.filter(action => !action.mobileHidden))
const activeIndex = computed(() => Math.max(0, props.windows.findIndex(item => item.id === activeId.value)))
const activeWindow = computed(() => props.windows[activeIndex.value])
const displayError = computed(() => actionError.value ?? props.error)

function unopenedAttr(item: WindowItem): Record<string, string> {
  return { [`data-unopened-${item.unopenedKind ?? item.slot ?? item.id}`]: "" }
}

function isViewActive(viewId: string): boolean {
  return activeId.value === viewId && !overviewOpen.value && !zooming.value && !layout.sidebarOpen
}

function blurFocusedInput(): void {
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement || active.isContentEditable) {
    active.blur()
  }
}

function reveal(index: number): void {
  const item = props.windows[index]
  // A peek or overview must not start a lazy live connection (terminal, remote desktop, web preview).
  if (item && !item.lazy) visited.value.add(item.id)
}

function select(index: number): void {
  const item = props.windows[index]
  if (!item) return
  visited.value.add(item.id)
  if (overviewOpen.value || zooming.value) void transitionOverview(false, item.id)
  else activeId.value = item.id
}

function focus(id: string): boolean {
  const index = props.windows.findIndex(item => item.id === id)
  if (index < 0) return false
  select(index)
  return true
}

watch(() => props.scopeKey, () => {
  const next = resolveInitialId()
  activeId.value = next
  visited.value = new Set(next ? [next] : [])
  overviewOpen.value = false
  actionError.value = undefined
})

watch(() => props.pendingActiveId, id => {
  if (id && focus(id)) emit("fulfilledRequest")
})

watch(() => props.windows, next => {
  const currentIds = new Set(next.map(item => item.id))
  for (const id of [...visited.value]) {
    if (!currentIds.has(id)) visited.value.delete(id)
  }
  if (props.pendingActiveId && currentIds.has(props.pendingActiveId) && focus(props.pendingActiveId)) {
    emit("fulfilledRequest")
    return
  }
  if (!next.some(item => item.id === activeId.value)) {
    const fallback = (props.defaultActiveId && currentIds.has(props.defaultActiveId) ? props.defaultActiveId : next[0]?.id) ?? ""
    activeId.value = fallback
    if (fallback) visited.value.add(fallback)
  }
})

watch(() => layout.sidebarOpen, open => { if (open && overviewOpen.value) void transitionOverview(false) })
watch(activeId, (next, previous) => { if (previous && next !== previous) blurFocusedInput() })
watch(overviewOpen, open => { if (open) blurFocusedInput() })

async function runAction(action: WindowAction): Promise<void> {
  if (busy.value || action.disabled) return
  busy.value = true
  actionError.value = undefined
  try {
    const createdId = await action.open()
    if (createdId) {
      await nextTick()
      focus(createdId)
    }
  } catch (reason) {
    actionError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    busy.value = false
  }
}

async function closeWindow(item: WindowItem): Promise<void> {
  if (busy.value || item.kind !== "removable") return
  busy.value = true
  actionError.value = undefined
  try {
    await props.onCloseWindow(item.id)
    visited.value.delete(item.id)
  } catch (reason) {
    actionError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    busy.value = false
  }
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
const zooming = computed(() => props.windows.some(item => surfaceMotion[item.id]))
const settlingOverview = ref(false)
const pagerMode = computed(() => !overviewOpen.value && !zooming.value && !settlingOverview.value)
const scrollOrigin = ref(0)
const scrollOriginX = ref(0)
const cardWidth = computed(() => Math.max(0, (viewportWidth.value - 56) / 3))
const cardScale = computed(() => viewportWidth.value > 0 ? cardWidth.value / viewportWidth.value : 1)
const rowHeight = computed(() => viewportHeight.value * cardScale.value + 52)
const gridHeight = computed(() => Math.ceil(props.windows.length / 3) * rowHeight.value + 16)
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
  if (open) props.windows.forEach((_, index) => reveal(index))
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

const defaultViewId = computed(() => props.defaultActiveId ?? props.windows[0]?.id ?? "")

function handleEscape(): void {
  if (overviewOpen.value) {
    dismissOverview()
    return
  }
  if (defaultViewId.value && activeId.value !== defaultViewId.value) {
    focus(defaultViewId.value)
  }
}

const { scrolling } = useMobileViewportSwipe({
  scroller,
  width: () => viewportWidth.value,
  index: () => activeIndex.value,
  count: () => props.windows.length,
  enabled: () => pagerMode.value && !layout.sidebarOpen,
  reducedMotion: () => reducedMotion.value === "reduce",
  select,
  reveal,
})

defineExpose({ focus })
</script>

<template>
  <component
    :is="as"
    data-mobile-windows
    :data-mobile-default-view="defaultViewId || undefined"
    :data-mobile-active-view="activeId || undefined"
    class="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-ui-canvas"
    @keydown.esc="handleEscape"
  >
    <header
      class="box-content flex h-12 shrink-0 items-center gap-2 pr-3"
      :class="{
        'titlebar-overlay-inset': platform === 'win32' || platform === 'linux',
        'pl-20': platform === 'darwin',
        'pl-3': platform !== 'darwin',
      }"
    >
      <WindowToolbar :history="layout.chromelessRouteDiverged" />
      <slot name="prefix" />
      <h1 class="m-0 min-w-0 flex-1 truncate text-sm font-medium">{{ overviewOpen ? t('mobileViews.overview') : activeWindow?.title }}</h1>
      <div v-if="headerActionsFor" :id="headerId" v-show="activeId === headerActionsFor && !overviewOpen" />
      <UiButton v-if="showOverviewButton" variant="ghost" size="icon" :label="overviewOpen ? t('common.close') : t('mobileViews.overview')" :aria-expanded="overviewOpen" data-open-overview @click="toggleOverview"><component :is="overviewOpen ? X : Grid3x3" :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
    </header>
    <ErrorNotice v-if="displayError" :error="displayError" />
    <div ref="viewport" data-mobile-viewport class="relative min-h-0 flex-1 overflow-hidden" :class="{ dragging: scrolling, zooming }">
      <div
        ref="scroller"
        data-mobile-pager
        class="mobile-pager-scroller absolute inset-0 overscroll-contain"
        :class="overviewOpen ? 'overflow-x-hidden overflow-y-auto' : pagerMode ? 'snap-x snap-mandatory overflow-x-auto overflow-y-hidden scrollbar-none [-webkit-overflow-scrolling:touch]' : 'overflow-clip'"
        :data-view-overview="overviewOpen ? '' : undefined"
      >
        <div
          ref="stage"
          class="relative"
          :style="{
            width: pagerMode && viewportWidth > 0 ? `${windows.length * viewportWidth}px` : '100%',
            height: overviewOpen ? 'auto' : `${viewportHeight}px`,
            minHeight: overviewOpen ? `${gridHeight}px` : '0px',
            paddingTop: overviewOpen ? `${gridHeight}px` : '0px',
          }"
        >
          <div v-if="pagerMode" class="pointer-events-none absolute inset-0 flex" aria-hidden="true">
            <div v-for="item in windows" :key="item.id" class="h-full shrink-0 snap-start snap-always" :style="{ width: viewportWidth > 0 ? `${viewportWidth}px` : '100%' }" />
          </div>
          <MobileViewFrame
            v-for="(item, index) in windows"
            :key="item.id"
            :data-mobile-view="item.id"
            :aria-hidden="!overviewOpen && item.id !== activeId"
            :title="item.title"
            :active="item.id === activeId"
            :preview="overviewOpen"
            :source-width="viewportWidth"
            :source-height="viewportHeight"
            :x="overviewOpen ? 16 + (index % 3) * (cardWidth + 12) : pagerMode ? index * viewportWidth : (index - activeIndex) * viewportWidth"
            :y="overviewOpen ? 48 + Math.floor(index / 3) * rowHeight : 0"
            :scale="overviewOpen ? cardScale : 1"
            :closable="item.kind === 'removable'"
            :busy="busy"
            :direct="pagerMode"
            :scroll-origin="scrollOrigin"
            :scroll-origin-x="scrollOriginX"
            @motion="surfaceMotion[item.id] = $event"
            @select="select(index)"
            @close="closeWindow(item)"
          >
            <slot
              v-if="visited.has(item.id)"
              :name="`panel-${item.slot ?? item.id}`"
              :panel-id="item.id"
              :params="item.params ?? {}"
              :active="isViewActive(item.id)"
              :visible="isViewActive(item.id)"
              :activated="true"
            />
            <div
              v-else
              v-bind="unopenedAttr(item)"
              class="flex h-full flex-col items-center justify-center gap-6 px-8 text-center text-ui-text-muted"
            >
              <component :is="item.icon" v-if="item.icon && typeof item.icon !== 'string'" :size="80" :stroke-width="1.25" aria-hidden="true" />
              <span class="text-4xl">{{ item.unopenedLabel ?? item.title }}</span>
            </div>
          </MobileViewFrame>
          <div v-if="overviewOpen && visibleActions.length" class="[container:overview-actions/inline-size]">
            <div data-overview-actions class="flex flex-col gap-2 px-4 pb-[calc(1.25rem+var(--safe-area-bottom,0px))] @[40rem]/overview-actions:flex-row @[40rem]/overview-actions:flex-wrap @[40rem]/overview-actions:[flex-wrap:balance]">
              <button
                v-for="action in visibleActions"
                :key="action.id"
                type="button"
                :disabled="busy || action.disabled"
                v-bind="action.mobileAttr ? { [action.mobileAttr]: '' } : {}"
                class="ui-button min-h-11 w-full whitespace-normal wrap-break-word text-center disabled:op-40 @[40rem]/overview-actions:w-auto @[40rem]/overview-actions:flex-[1_1_11rem]"
                @click="runAction(action)"
              >
                <Plus v-if="action.id === 'terminal'" :size="18" class="shrink-0" aria-hidden="true" />
                <component :is="action.icon" v-else-if="action.icon && typeof action.icon !== 'string'" :size="18" class="shrink-0" aria-hidden="true" />
                <span v-else-if="typeof action.icon === 'string'" class="text-xs font-semibold" aria-hidden="true">{{ action.icon }}</span>
                {{ action.mobileLabel ?? action.label }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </component>
</template>
