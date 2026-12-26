<script setup lang="ts">
import { Pin, Unplug } from "@lucide/vue"
import { useArrayFilter } from "@vueuse/core"
import { computed, useId } from "vue"
import { useI18n } from "vue-i18n"
import { useRoute, useRouter } from "vue-router"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useSessionLabel } from "../../composables/useSessionLabel.ts"
import { useSidebarFilter } from "../../composables/useSidebarFilter.ts"
import { pinnedSessionOrderGroup, useSidebarOrder } from "../../composables/useSidebarOrder.ts"
import { useWorkspaceAgentSummary } from "../../composables/useWorkspaceAgentSummary.ts"
import { sessionUnreadKind, type SessionUnreadKind } from "../../services/agent-conversation.ts"
import { pushMachineRoute } from "../../services/workspace-agent-navigation.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { usePinnedSessionsStore, type PinnedSessionItem } from "../../stores/pinned-sessions.ts"
import SessionContextMenu from "../session/SessionContextMenu.vue"
import SessionHoverTooltip from "./SessionHoverTooltip.vue"
import SessionWorkingIndicator from "./SessionWorkingIndicator.vue"
import SessionUnreadIndicator from "./SessionUnreadIndicator.vue"
import SessionPullRequestIndicators from "./SessionPullRequestIndicators.vue"
import SidebarReorderRow from "./SidebarReorderRow.vue"

const { t } = useI18n()
const id = useId()
const pins = usePinnedSessionsStore()
const fleet = useFleetStore()
const layout = useLayoutStore()
const saSummary = useWorkspaceAgentSummary()
const account = useAccountSession()
const route = useRoute()
const router = useRouter()
const sessionLabel = useSessionLabel()
const visiblePins = useArrayFilter(() => pins.items, item =>
  item.archiveState !== "archived"
  && layout.shellScope.allowsPin(item, id => fleet.findSession(id)?.workspace),
)
const sidebarFilter = useSidebarFilter()
const sidebarOrder = useSidebarOrder()
const filteredPins = computed(() => {
  const mode = sidebarFilter.filter.value
  if (mode === "all") return visiblePins.value
  return visiblePins.value.filter(item => {
    const busy = Boolean(pinWorking(item))
    return mode === "working" ? busy : !busy && pinUnread(item)
  })
})
const orderedPins = computed(() => sidebarOrder.ordered(pinnedSessionOrderGroup, filteredPins.value.map(item => ({
  ...item, id: JSON.stringify([item.machineId, item.sessionId]),
}))))
const pinLabel = (item: { sessionId: string; title: string }) => sessionLabel({ id: item.sessionId, title: item.title })
function pinWorking(item: PinnedSessionItem) {
  if (!item.online) return false
  return item.archiveState === "archiving" ? "archiving" : item.working
}
function pinUnread(item: PinnedSessionItem): SessionUnreadKind | false {
  const kind = sessionUnreadKind(item)
  if (!kind) return false
  if (kind === "manual") return kind
  return saSummary.isDelegatedWorkerSuperseded(item.machineId, item.sessionId, item.lastCompletedSeq) ? false : kind
}

function active(machineId: string, sessionId: string): boolean {
  return route.name === "session" && route.params.sessionId === sessionId
    && (!account || account.machineId.value === machineId)
}
function open(machineId: string, sessionId: string): void {
  pushMachineRoute(router, account, machineId, { name: "session", params: { sessionId } })
}
</script>

<template>
  <section v-if="orderedPins.length" :aria-labelledby="id" data-pinned-sessions class="sidebar-pinned-section mb-5">
    <div class="sidebar-sticky-header sidebar-sticky-section mb-1" data-sidebar-sticky="pinned">
      <h2 :id="id" class="m-0 flex h-7 items-center px-2.5 text-xs font-normal text-ui-text-faint">
        {{ t('pinnedSessions.title') }}
      </h2>
    </div>
    <div class="sidebar-sticky-fade sidebar-sticky-fade-pinned" aria-hidden="true" />
    <ul class="m-0 flex list-none flex-col gap-1 p-0">
      <SidebarReorderRow v-for="item in orderedPins" :key="item.id" v-slot="{ source }" as="li" :group="pinnedSessionOrderGroup" :id="item.id" :items="orderedPins" class="sidebar-pinned-row" :data-pinned-machine="item.machineId" :data-pinned-session="item.sessionId" :data-sidebar-session="item.sessionId" :data-sidebar-session-active="active(item.machineId, item.sessionId) ? 'true' : undefined">
        <SessionContextMenu :machine-id="item.machineId" :machine-name="item.machineName" :session-id="item.sessionId" :title="item.title" :context="item.context" :archive-state="item.archiveState" :online="item.online" :disabled="!item.online || !item.loaded" :peek-open="() => open(item.machineId, item.sessionId)">
          <SessionHoverTooltip :machine-id="item.machineId" :session-id="item.sessionId" :title="pinLabel(item)" :machine-name="item.machineName" :online="item.online" :context="item.context">
            <button
              v-bind="source"
              type="button"
              class="ui-nav-item w-full px-2.5 text-left"
              :class="active(item.machineId, item.sessionId) && 'ui-nav-active'"
              :aria-current="active(item.machineId, item.sessionId) ? 'page' : undefined"
              @click="open(item.machineId, item.sessionId)"
            >
              <Pin :size="15" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
              <span class="min-w-0 flex-1 truncate">{{ pinLabel(item) }}</span>
              <SessionPullRequestIndicators :machine-id="item.machineId" :session-id="item.sessionId" />
              <SessionWorkingIndicator v-if="pinWorking(item)" :state="pinWorking(item)" />
              <SessionUnreadIndicator v-else-if="pinUnread(item)" :kind="pinUnread(item) || 'completed'" />
              <span v-if="!item.online" class="inline-flex shrink-0 items-center text-ui-warning" :title="t('machine.offline')">
                <Unplug :size="14" :stroke-width="1.75" aria-hidden="true" />
                <span class="sr-only">{{ t('machine.offline') }}</span>
              </span>
            </button>
          </SessionHoverTooltip>
        </SessionContextMenu>
      </SidebarReorderRow>
    </ul>
  </section>
</template>
