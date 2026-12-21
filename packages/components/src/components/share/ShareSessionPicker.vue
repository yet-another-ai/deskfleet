<script setup lang="ts">
import { Check, ChevronRight, LoaderCircle, MessageSquare, Search, Unplug } from "@lucide/vue"
import { computed, ref, useId } from "vue"
import { useI18n } from "vue-i18n"
import type { ShareSessionGroup, ShareSessionTarget } from "../../services/incoming-share.ts"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import SearchHighlight from "../search/SearchHighlight.vue"

const props = defineProps<{
  groups: ShareSessionGroup[]
  modelValue?: ShareSessionTarget
  loading?: boolean
  error?: unknown
  disabled?: boolean
}>()
const emit = defineEmits<{ "update:modelValue": [value: ShareSessionTarget]; retry: [] }>()
const { t } = useI18n()
const inputId = useId()
const query = ref("")
const collapsed = ref<Set<string>>(new Set())

const searching = computed(() => query.value.trim().length > 0)
const filteredGroups = computed(() => {
  const needle = query.value.trim().toLocaleLowerCase()
  if (!needle) return props.groups
  return props.groups.map(group => ({
    ...group,
    sessions: group.machineName.toLocaleLowerCase().includes(needle)
      ? group.sessions
      : group.sessions.filter(session => session.title.toLocaleLowerCase().includes(needle)),
  })).filter(group => group.sessions.length > 0)
})
const hasSessions = computed(() => filteredGroups.value.some(group => group.sessions.length > 0))
const groupOpen = (group: ShareSessionGroup) => searching.value || !collapsed.value.has(group.machineId)
const isSelected = (machineId: string, sessionId: string) =>
  props.modelValue?.machineId === machineId && props.modelValue?.sessionId === sessionId

function toggleGroup(group: ShareSessionGroup): void {
  if (searching.value) return
  const next = new Set(collapsed.value)
  if (next.has(group.machineId)) next.delete(group.machineId)
  else next.add(group.machineId)
  collapsed.value = next
}
</script>

<template>
  <div class="flex min-h-0 flex-col overflow-hidden rounded-xl border border-ui-border bg-ui-canvas" data-share-session-picker>
    <div class="relative shrink-0 border-b border-ui-border">
      <label :for="inputId" class="sr-only">{{ t("share.searchSessions") }}</label>
      <Search :size="14" class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ui-text-muted" aria-hidden="true" />
      <input
        :id="inputId"
        v-model="query"
        type="search"
        class="h-9 w-full bg-transparent pr-3 pl-8 text-[13px] outline-none placeholder:text-ui-text-faint"
        :placeholder="t('share.searchSessions')"
        :disabled="disabled || loading || !groups.length"
        maxlength="256"
      />
    </div>

    <UiScrollArea class="max-h-64 min-h-24 sm:max-h-72" fade-size="sm" content-class="py-1" data-share-session-list>
      <div v-if="loading" role="status" class="flex items-center gap-2 px-3 py-4 text-[13px] text-ui-text-muted">
        <LoaderCircle :size="14" class="animate-spin" aria-hidden="true" />
        {{ t("share.loadingSessions") }}
      </div>
      <ErrorNotice v-else-if="error" :error="error" class="m-2">
        <UiButton size="sm" type="button" @click="emit('retry')">{{ t("folderPicker.retry") }}</UiButton>
      </ErrorNotice>
      <p v-else-if="!hasSessions" class="m-0 px-3 py-5 text-center text-[13px] text-ui-text-muted">
        {{ searching ? t("share.noSessionMatches") : t("share.noSessions") }}
      </p>
      <ul v-else class="m-0 flex list-none flex-col p-0">
        <li v-for="group in filteredGroups" :key="group.machineId" :data-share-session-machine="group.machineId">
          <button
            type="button"
            class="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-2 text-left text-xs font-medium text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-ui-text-muted"
            :aria-expanded="groupOpen(group)"
            :aria-controls="`share-sessions-${group.machineId}`"
            :disabled="searching"
            :data-share-session-group="group.machineId"
            @click="toggleGroup(group)"
          >
            <ChevronRight :size="13" :stroke-width="1.75" class="shrink-0 ui-motion" :class="groupOpen(group) && 'rotate-90'" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate">{{ group.machineName }}</span>
            <span class="shrink-0 text-[11px] tabular-nums text-ui-text-faint">{{ group.sessions.length }}</span>
            <Unplug v-if="!group.online" :size="13" :stroke-width="1.75" class="shrink-0 text-ui-warning" :aria-label="t('machine.offline')" />
          </button>
          <ul v-show="groupOpen(group)" :id="`share-sessions-${group.machineId}`" class="m-0 flex list-none flex-col gap-0.5 px-1 pb-1.5">
            <li v-for="session in group.sessions" :key="`${group.machineId}:${session.id}`">
              <button
                type="button"
                class="ui-nav-item min-h-8 w-full cursor-pointer px-2.5 text-left text-[13px]"
                :class="isSelected(group.machineId, session.id) && 'ui-nav-active'"
                :aria-pressed="isSelected(group.machineId, session.id)"
                :disabled="disabled || !group.online"
                :data-share-session-id="session.id"
                :data-share-session-machine-id="group.machineId"
                @click="emit('update:modelValue', { machineId: group.machineId, sessionId: session.id })"
              >
                <MessageSquare :size="14" :stroke-width="1.75" class="shrink-0 opacity-75" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">
                  <SearchHighlight v-if="searching" :text="session.title" :query="query" />
                  <template v-else>{{ session.title }}</template>
                </span>
                <Check v-if="isSelected(group.machineId, session.id)" :size="14" :stroke-width="2" class="shrink-0" aria-hidden="true" />
              </button>
            </li>
          </ul>
        </li>
      </ul>
    </UiScrollArea>
  </div>
</template>
