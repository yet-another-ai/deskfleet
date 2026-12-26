<script setup lang="ts">
import { computed, inject, type Component, type HTMLAttributes } from "vue"
import { RouterLink, routerKey, type RouteLocationRaw } from "vue-router"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { router as appRouter } from "../../router/index.ts"
import { withMachineRoute, type MachineScopedRouteLike } from "../../services/workspace-agent-navigation.ts"

const props = defineProps<{
  to: RouteLocationRaw
  machineId?: string
  compact?: boolean
  icon?: Component
  label: string
  dragSource?: HTMLAttributes
  /** Nesting below the machine: 0 for machine items, 1 under a workspace, 2 under a worktree. */
  depth: 0 | 1 | 2
}>()

const account = useAccountSession()
const activeRouter = inject(routerKey, undefined) ?? appRouter
const selected = computed(() => !account || !props.machineId || account.machineId.value === props.machineId)
const qualifiedTo = computed(() =>
  account && props.machineId
    ? withMachineRoute(props.to, props.machineId, account.teamId?.value)
    : props.to,
)
const indent = { 0: "pl-2.5", 1: "pl-4", 2: "pl-[41px]" } as const

function open(
  event: MouseEvent,
  navigate: (event?: MouseEvent) => unknown,
  resolvedRoute: MachineScopedRouteLike,
): void {
  if (activeRouter !== appRouter && !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey) {
    if (account?.syncRouteOwner?.(resolvedRoute) === false) {
      event.preventDefault()
      return
    }
  }
  void navigate(event)
}
</script>

<template>
  <RouterLink
    :to="qualifiedTo"
    v-slot="{ href, navigate, route: resolvedRoute, isActive }"
    custom
  >
    <div
      class="group flex items-center ui-motion"
      :class="[
        compact ? 'h-6 w-6 justify-center rounded-md' : 'min-h-8 rounded-lg',
        selected && isActive
          ? 'ui-nav-active hover:bg-ui-accent/20'
          : compact
            ? 'text-ui-text-faint hover:bg-ui-text/8 hover:text-ui-text'
            : 'text-ui-text hover:bg-ui-hover',
      ]"
    >
      <a
        v-bind="dragSource"
        :href="href"
        :title="compact ? label : undefined"
        class="flex min-h-full min-w-0 flex-1 items-center gap-2.5 text-[13px] text-current no-underline active:scale-[0.985]"
        :class="compact ? 'justify-center px-0' : ['py-1', indent[depth], $slots.actions ? 'pr-2.5 group-hover:pr-1 can-hover:group-has-[:focus-visible]:pr-1' : 'pr-2.5']"
        :aria-current="selected && isActive ? 'page' : undefined"
        @click="open($event, navigate, resolvedRoute)"
      >
        <slot name="icon"><component v-if="icon" :is="icon" :size="compact ? 14 : 15" :stroke-width="1.75" class="shrink-0" aria-hidden="true" /></slot>
        <span :class="compact ? 'sr-only' : 'min-w-0 flex-1 truncate'">{{ label }}</span>
        <span
          v-if="$slots.trailing"
          class="inline-flex shrink-0 items-center justify-center gap-1.5 ui-motion"
          :class="$slots.actions ? 'group-hover:op-0 can-hover:group-has-[:focus-visible]:op-0' : undefined"
        ><slot name="trailing" /></span>
      </a>
      <div
        v-if="$slots.actions && !compact"
        class="pointer-events-none hidden shrink-0 items-center pr-1 op-0 ui-motion can-hover:flex group-hover:pointer-events-auto group-hover:op-100 can-hover:group-has-[:focus-visible]:pointer-events-auto can-hover:group-has-[:focus-visible]:op-100"
      ><slot name="actions" /></div>
    </div>
  </RouterLink>
</template>
