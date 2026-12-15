<script setup lang="ts">
import { vNavigationMotion } from "../directives/navigation-motion.ts"
import { useNavigationMotion } from "../composables/useNavigationMotion.ts"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink } from "vue-router"
import PaneHeader from "../components/chrome/PaneHeader.vue"
import ResourcePath from "../components/chrome/ResourcePath.vue"
import DirectoryList from "../components/catalog/DirectoryList.vue"
import UiScrollArea from "../components/common/UiScrollArea.vue"
import SessionContextMenu from "../components/session/SessionContextMenu.vue"
import { useWorktreeLabel } from "../composables/useWorktreeLabel.ts"
import { useSessionLabel } from "../composables/useSessionLabel.ts"
import { useFleetStore } from "../stores/fleet.ts"

const props = defineProps<{ worktreeId: string }>()
const { t } = useI18n()
const motion = useNavigationMotion()
const worktreeLabel = useWorktreeLabel()
const sessionLabel = useSessionLabel()
const fleet = useFleetStore()
const location = computed(() => fleet.findWorktree(props.worktreeId))
const available = computed(() => fleet.canManageCatalog && location.value?.machine.online)
const archiveState = computed(() => location.value?.session.archiveState)
const archived = computed(() => archiveState.value === "archiving" || archiveState.value === "archived")
</script>

<template>
  <PaneHeader>
    <template v-if="location">
      {{ worktreeLabel(location.session) }}
      <ResourcePath :segments="[location.machine.name, ...(location.workspace ? [location.workspace.name] : []), sessionLabel(location.session)]" />
    </template>
  </PaneHeader>
  <div v-if="!location" class="flex min-h-0 flex-1 items-center justify-center px-6 text-ui-text-muted">
    {{ fleet.catalogLoading ? t("catalog.loading") : t("worktree.notFound") }}
  </div>
  <UiScrollArea v-else class="min-h-0 flex-1">
    <div v-navigation-motion="motion" class="mx-auto flex max-w-3xl flex-col gap-8 px-6 pb-10 pt-6">
      <p v-if="!available" class="ui-notice m-0 border-ui-border bg-ui-surface text-ui-text-muted">{{ t("catalog.offline") }}</p>
      <p v-if="archived" class="ui-notice m-0 border-ui-border bg-ui-surface text-ui-text-muted">{{ t(archiveState === 'archived' ? 'agent.archived' : 'agent.archiving') }}</p>
      <section>
        <h2 class="ui-section-title mb-2">{{ t("worktree.directories") }}</h2>
        <DirectoryList :directories="location.worktree.directories" :disabled="!available || archived" :owner="{ sessionId: location.session.id, worktreeId: location.worktree.id }" />
      </section>
      <section>
        <h2 class="ui-section-title mb-2">{{ t("worktree.session") }}</h2>
        <ul class="ui-card">
          <li>
            <SessionContextMenu
              :machine-id="location.machine.id"
              :session-id="location.session.id"
              :title="location.session.title ?? ''"
              :context="location.session.context"
              :archive-state="location.session.archiveState"
              :disabled="!location.machine.online"
            >
              <RouterLink :to="{ name: 'session', params: { sessionId: location.session.id } }" class="ui-card-row ui-motion hover:bg-ui-hover">{{ sessionLabel(location.session) }}</RouterLink>
            </SessionContextMenu>
          </li>
        </ul>
      </section>
    </div>
  </UiScrollArea>
</template>
