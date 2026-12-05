<script setup lang="ts">
import { vNavigationMotion } from "../../directives/navigation-motion.ts"
import { COMPACT_SETTINGS_QUERY, type NavigationTransition } from "../../services/navigation-motion.ts"
import { syncThemeColor } from "../../stores/appearance.ts"
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import SidebarLink from "../sidebar/SidebarLink.vue"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"

import { ArrowLeft, ChevronLeft, ChevronRight } from "@lucide/vue"
import { useEventListener, useMediaQuery } from "@vueuse/core"
import { computed, inject, onScopeDispose, useTemplateRef, watch, watchPostEffect, type Component } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink, routeLocationKey, routerKey, type RouteLocationRaw } from "vue-router"

export type SettingsIconTone = "accent" | "violet" | "amber" | "emerald" | "sky" | "pink" | "slate"

export interface SettingsSectionItem {
  to: RouteLocationRaw
  mobileTo?: RouteLocationRaw
  icon: Component
  label: string
  mobileLabel?: string
  value?: string
  group?: string
  tone?: SettingsIconTone
  active?: boolean
}

const TONES: Record<SettingsIconTone, string> = {
  accent: "var(--ui-color-accent)",
  emerald: "var(--ui-color-success)",
  violet: "light-dark(oklch(0.58 0.18 300deg), oklch(0.76 0.14 300deg))",
  amber: "light-dark(oklch(0.62 0.16 68deg), oklch(0.8 0.14 74deg))",
  sky: "light-dark(oklch(0.58 0.14 235deg), oklch(0.78 0.12 230deg))",
  pink: "light-dark(oklch(0.59 0.18 350deg), oklch(0.77 0.14 350deg))",
  slate: "var(--ui-color-text-muted)",
}

const props = defineProps<{
  title?: string
  sections?: readonly SettingsSectionItem[]
  index?: boolean
  indexRoute?: RouteLocationRaw
  parentRoute?: { to: RouteLocationRaw; label: string }
  wide?: boolean
  motion?: NavigationTransition
}>()
const emit = defineEmits<{ back: [] }>()

const platformClient = usePlatformClient()
const { t } = useI18n()
const router = inject(routerKey, undefined)
const route = inject(routeLocationKey, undefined)
const platform = platformClient.platform
const compact = useMediaQuery(COMPACT_SETTINGS_QUERY)
const contentScroll = useTemplateRef<InstanceType<typeof UiScrollArea>>("contentScroll")

const mobileTwoLevel = computed(() => compact.value && (props.sections?.length ?? 0) > 0)
const mobileIndex = computed(() => mobileTwoLevel.value && !!props.index)
const pageTitle = computed(() => props.title ?? t("nav.settings"))
const upTarget = computed(() => props.parentRoute ?? (props.indexRoute ? { to: props.indexRoute, label: pageTitle.value } : undefined))
const groups = computed(() => {
  const out: SettingsSectionItem[][] = []
  let prev: string | undefined
  for (const item of props.sections ?? []) {
    const key = item.group ?? ""
    if (!out.length || key !== prev) { out.push([item]); prev = key }
    else out.at(-1)!.push(item)
  }
  return out
})

watchPostEffect(() => { void compact.value; syncThemeColor() })
onScopeDispose(() => queueMicrotask(syncThemeColor))
watch(() => route?.fullPath, () => {
  const viewport = contentScroll.value?.viewportElement
  if (viewport) viewport.scrollTop = 0
})

function stepBack(): void {
  if (!mobileIndex.value && upTarget.value && router) {
    const back = (window.history.state as { back?: string | null } | null)?.back?.split("?")[0]
    if (back === router.resolve(upTarget.value.to).path) router.back()
    else void router.replace(upTarget.value.to)
    return
  }
  emit("back")
}

useEventListener(window, "keydown", (event: KeyboardEvent) => {
  if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('dialog[open], [data-dismissable-layer]:not([data-state="closed"]):not(:has([role="tooltip"]))')) return
  if (mobileTwoLevel.value) stepBack()
  else emit("back")
})
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row" :class="mobileTwoLevel ? 'bg-ui-sidebar' : 'bg-ui-canvas'" :data-mobile-settings="compact ? '' : undefined">
    <header v-if="mobileTwoLevel" class="app-drag titlebar-overlay-inset flex h-11 shrink-0 items-center pr-3" :class="platform === 'darwin' ? 'pl-20' : 'pl-1.5'">
      <button type="button" class="app-no-drag inline-flex h-9 max-w-[70%] items-center gap-0.5 rounded-lg px-2 text-sm font-medium text-ui-accent ui-motion hover:bg-ui-hover active:scale-[0.98] active:bg-ui-active" data-settings-back @click="platformClient.haptic?.('tick'); stepBack()">
        <ChevronLeft :size="20" :stroke-width="2.1" class="-ml-1 shrink-0" aria-hidden="true" />
        <span class="truncate">{{ !mobileIndex && upTarget ? upTarget.label : t("settings.back") }}</span>
      </button>
    </header>

    <nav v-else :aria-label="t('settings.sections')" class="flex w-full shrink-0 flex-col border-b border-ui-border bg-ui-sidebar pb-2 md:w-65 md:border-b-0 md:border-r md:pb-0">
      <div class="app-drag flex h-12 shrink-0 items-center pr-2" :class="platform === 'darwin' ? 'pl-24' : 'pl-2'">
        <UiButton variant="ghost" size="sm" type="button" class="cursor-pointer hover:bg-ui-hover hover:text-ui-text" @click="emit('back')">
          <ArrowLeft :size="16" :stroke-width="1.75" aria-hidden="true" />{{ t("settings.back") }}
        </UiButton>
      </div>
      <div class="flex min-h-0 min-w-0 gap-0.5 overflow-x-auto px-2 [&>*]:shrink-0 md:flex-col md:overflow-y-auto">
        <SidebarLink v-for="(item, i) in sections" :key="i" :to="item.to" :icon="item.icon" :label="item.label" :class="{ 'ui-nav-active': item.active }" replace />
        <slot name="nav" />
      </div>
    </nav>

    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <div v-if="!mobileTwoLevel" class="app-drag titlebar-overlay-inset hidden h-12 shrink-0 md:block" />
      <UiScrollArea ref="contentScroll" class="min-h-0 flex-1" :viewport-class="mobileTwoLevel ? 'px-4 pb-[calc(2.5rem+var(--safe-area-bottom,0px))] pt-1 sm:px-5' : 'px-4 pb-[calc(2.5rem+var(--safe-area-bottom,0px))] pt-6 sm:px-5 md:px-8 md:pt-0 lg:px-14'">
        <div v-navigation-motion="motion" class="mx-auto" :class="!mobileIndex && wide ? 'max-w-6xl' : 'max-w-3xl'">
          <template v-if="mobileIndex">
            <h1 class="m-0 mb-4 px-0.5 text-[26px] font-bold leading-tight tracking-tight text-ui-text">{{ pageTitle }}</h1>
            <div v-if="$slots.indexHeader" class="mb-4"><slot name="indexHeader" /></div>
            <nav :aria-label="t('settings.sections')" class="flex flex-col gap-4" data-settings-index>
              <ul v-for="(group, gi) in groups" :key="gi" class="ui-card shadow-ui-card">
                <li v-for="(item, ii) in group" :key="ii">
                  <RouterLink :to="item.mobileTo ?? item.to" class="flex min-h-12.5 items-center gap-3 px-3.5 py-2.5 text-ui-text no-underline ui-motion hover:bg-ui-hover active:bg-ui-active" @click="platformClient.haptic?.('tick')">
                    <span class="settings-tile squircle-lg flex h-8 w-8 shrink-0 items-center justify-center" :style="item.tone && { '--tile': TONES[item.tone] }" aria-hidden="true">
                      <component :is="item.icon" :size="17" :stroke-width="1.85" />
                    </span>
                    <span class="min-w-0 flex-1 truncate text-[15px] leading-snug" data-settings-label>{{ item.mobileLabel ?? item.label }}</span>
                    <span v-if="item.value" class="max-w-34 shrink-0 truncate text-[13px] text-ui-text-muted">{{ item.value }}</span>
                    <ChevronRight :size="16" :stroke-width="2" class="shrink-0 text-ui-text-faint/75" aria-hidden="true" />
                  </RouterLink>
                </li>
              </ul>
            </nav>
          </template>
          <slot v-else />
        </div>
      </UiScrollArea>
    </div>
  </div>
</template>

<style scoped>
.settings-tile {
  color: var(--tile, var(--ui-color-text-muted));
  background: color-mix(in srgb, currentColor 13%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 14%, transparent);
}
</style>
