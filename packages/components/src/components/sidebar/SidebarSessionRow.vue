<script setup lang="ts">
import { Archive } from "@lucide/vue"
import { computed, type HTMLAttributes } from "vue"
import { useI18n } from "vue-i18n"
import { useRouter, type RouteLocationRaw } from "vue-router"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useSessionLabel } from "../../composables/useSessionLabel.ts"
import { sessionUnreadKind, type SessionActivity, type SessionUnreadKind } from "../../services/agent-conversation.ts"
import { pushMachineRoute } from "../../services/workspace-agent-navigation.ts"
import { resolveSessionIndicator } from "../../services/workspace-agent-sidebar.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useCatalogEditsStore } from "../../stores/catalog-edits.ts"
import type { AgentSessionSummary } from "../../stores/fleet-types.ts"
import UiButton from "../common/UiButton.vue"
import SessionContextMenu from "../session/SessionContextMenu.vue"
import SessionHoverTooltip from "./SessionHoverTooltip.vue"
import SessionPullRequestIndicators from "./SessionPullRequestIndicators.vue"
import SessionUnreadIndicator from "./SessionUnreadIndicator.vue"
import SessionWorkingIndicator from "./SessionWorkingIndicator.vue"
import TreeLink from "./TreeLink.vue"

const props = withDefaults(defineProps<{
  machineId: string
  machineName?: string
  session: AgentSessionSummary
  online: boolean
  projectWorker?: boolean
  depth?: 0 | 1 | 2
  to: RouteLocationRaw
  dragSource?: HTMLAttributes
  unreadOverride?: SessionUnreadKind | boolean
  workingOverride?: SessionActivity | "archiving" | false
}>(), {
  depth: 2,
  unreadOverride: undefined,
  workingOverride: undefined,
})
const { t } = useI18n()
const router = useRouter()
const account = useAccountSession()
const sessionLabel = useSessionLabel()
const agents = useAgentSessionsStore()
const edits = useCatalogEditsStore()
const label = computed(() => edits.pendingTitle(props.session.id) || sessionLabel(props.session))
const indicator = computed(() => props.workingOverride !== undefined
  ? props.workingOverride
  : resolveSessionIndicator(props.session, agents.isWorking))
const unreadKind = computed<SessionUnreadKind | false>(() => {
  if (props.unreadOverride === undefined) return sessionUnreadKind(props.session)
  if (props.unreadOverride === true) return sessionUnreadKind(props.session) || "completed"
  return props.unreadOverride
})
const openFromPeek = () => pushMachineRoute(router, account, props.machineId, props.to)
</script>

<template>
  <SessionContextMenu
    v-slot="{ requestArchive, pending }"
    :machine-id="machineId"
    :machine-name="machineName ?? machineId"
    :session-id="session.id"
    :title="session.title ?? ''"
    :context="session.context"
    :archive-state="session.archiveState"
    :project-worker="projectWorker"
    :online="online"
    :disabled="!online"
    :peek-open="openFromPeek"
  >
    <!-- A Session's shells open in its bottom panel, not the sidebar. -->
    <SessionHoverTooltip
      :machine-id="machineId"
      :session-id="session.id"
      :title="label"
      :machine-name="machineName ?? machineId"
      :online="online"
      :context="session.context"
    >
      <TreeLink
        :machine-id="machineId"
        :to="to"
        :label="label"
        :depth="depth"
        :drag-source="dragSource"
      >
        <template #trailing>
          <SessionPullRequestIndicators :machine-id="machineId" :session-id="session.id" />
          <SessionWorkingIndicator v-if="indicator" :state="indicator" />
          <SessionUnreadIndicator v-else-if="unreadKind" :kind="unreadKind" />
        </template>
        <template v-if="session.archiveState === 'active' || session.archiveState === 'archiving'" #actions>
          <UiButton
            variant="ghost"
            size="icon"
            data-peek-ignore
            class="!h-6 !w-6 rounded-md text-current [&:not(:disabled,[aria-disabled=true])]:hover:bg-ui-text/8 [&:not(:disabled,[aria-disabled=true])]:hover:text-ui-text [&:not(:disabled,[aria-disabled=true])]:active:bg-ui-text/14"
            :label="t(session.archiveState === 'archiving' ? 'agent.retryArchive' : 'agent.archive')"
            :disabled="!online || pending || !session.context"
            @click="requestArchive()"
          >
            <Archive :size="14" :stroke-width="1.75" aria-hidden="true" />
          </UiButton>
        </template>
      </TreeLink>
    </SessionHoverTooltip>
  </SessionContextMenu>
</template>
