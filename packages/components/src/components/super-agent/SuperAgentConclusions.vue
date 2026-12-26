<script setup lang="ts">
import { BadgeCheck, ExternalLink } from "@lucide/vue"
import type { SuperAgentConclusion } from "@deskfleet/client/super-agent"
import { computed, inject } from "vue"
import { useI18n } from "vue-i18n"
import { routerKey } from "vue-router"
import { useAccountSession } from "../../composables/account-session-context.ts"
import { router as appRouter } from "../../router/index.ts"
import type { ConversationEntry } from "../../services/agent-conversation.ts"
import { pushMachineRoute } from "../../services/workspace-agent-navigation.ts"

const props = defineProps<{ conclusions: SuperAgentConclusion[]; projection: ConversationEntry[] }>()
const account = useAccountSession()
const activeRouter = inject(routerKey, undefined) ?? appRouter
const { t } = useI18n()
const normalize = (value: string) => value.trim().replace(/\s+/gu, " ")
const assistantMessages = computed(() => props.projection.flatMap(entry =>
  entry.kind === "message" && entry.role === "assistant"
    ? [normalize(entry.content.map(block => block.type === "text" ? block.text : "").join(""))] : []))
function echoed(conclusion: string): boolean {
  const target = normalize(conclusion)
  return assistantMessages.value.some(message => {
    const parts = message.split(target)
    return parts.slice(0, -1).some((before, i) =>
      !/[\p{L}\p{N}_]$/u.test(before) && !/^[\p{L}\p{N}_]/u.test(parts[i + 1]!))
  })
}
</script>

<template>
  <ol v-if="conclusions.length" class="m-0 mt-4 flex list-none flex-col gap-4 p-0" :aria-label="t('superAgent.acceptedOutcome')">
    <li v-for="row in conclusions" :key="JSON.stringify([row.objectiveId, row.revision])" data-accepted-objective class="min-w-0 border-t border-ui-border pt-3">
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <BadgeCheck :size="15" class="shrink-0 text-ui-accent" aria-hidden="true" />
        <strong class="font-medium text-ui-text">{{ t("superAgent.acceptedOutcome") }}</strong>
        <span class="text-ui-text-muted">{{ t("superAgent.objectiveRevision", { n: row.revision }) }}</span>
      </div>
      <p v-if="!echoed(row.conclusion)" class="my-2 whitespace-pre-wrap break-words text-sm text-ui-text">{{ row.conclusion }}</p>
      <details v-if="row.evidence.length" class="mt-2 text-xs">
        <summary class="w-fit cursor-pointer text-ui-text-muted">{{ t("superAgent.acceptedEvidence", { n: row.evidence.length }) }}</summary>
        <ul class="m-0 mt-2 flex list-none flex-col gap-2 border-l border-ui-border pl-3">
          <li v-for="item in row.evidence" :key="item.reportId" class="min-w-0">
            <button type="button" class="inline-flex max-w-full items-center gap-1 border-none bg-transparent p-0 text-left text-ui-accent hover:underline" :title="t('superAgent.openEvidenceSession')" @click="pushMachineRoute(activeRouter, account, item.machineId, { name: 'session', params: { sessionId: item.sessionId } })">
              <span class="break-all">{{ item.assignment }} · {{ item.artifact }}</span><ExternalLink :size="11" class="shrink-0" aria-hidden="true" />
            </button>
            <div v-for="reference in item.references" :key="reference" class="mt-0.5 break-all text-ui-text-muted">{{ reference }}</div>
          </li>
        </ul>
      </details>
    </li>
  </ol>
</template>
