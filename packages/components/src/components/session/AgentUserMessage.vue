<script setup lang="ts">
import { CircleAlert, CircleCheck, User } from "@lucide/vue"
import { usePreferredReducedMotion } from "@vueuse/core"
import { computed, onMounted, onScopeDispose, provide, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type { ConversationInput } from "../../services/agent-conversation.ts"
import { intlLocale, type AppLocale } from "@deskfleet/client/i18n"
import { useAgentActor } from "../../composables/useAgentActor.ts"
import { formatMessageTime } from "../../services/agent-format.ts"
import { consumeSentMessageTransition, type SentMessageTransition } from "../../services/message-sent-transition.ts"
import { conversationEntryIdKey } from "../../services/preview.ts"
import UserAvatar from "../common/UserAvatar.vue"
import WorkingSpinner from "../common/WorkingSpinner.vue"
import AgentActor from "./AgentActor.vue"
import McpActorBadge from "./McpActorBadge.vue"
import AgentContent from "./AgentContent.vue"
import AgentMessageActions from "./AgentMessageActions.vue"
import { registerMessageCopyText } from "./SessionPaneContextMenu.vue"
type DisplayInput = Pick<ConversationInput, "author" | "content" | "state" | "createdAt" | "deliveredAt" | "actualDelivery" | "dispatcher"> & { id?: string }
const props = defineProps<{ input: DisplayInput; copyContent?: ConversationInput["content"]; entryId?: string; disclosureId?: string; animateSend?: boolean; unattributedLabel?: string; canQuote?: boolean; canLocatePrevious?: boolean; alwaysShowActions?: boolean }>()
const emit = defineEmits<{ quote: []; avatarDblclick: []; locatePrevious: [] }>()
provide(conversationEntryIdKey, computed(() => props.entryId))
const { t, locale } = useI18n()
const { name, email, mcpSender } = useAgentActor(() => props.input.author)
const time = computed(() => formatMessageTime(props.input.deliveredAt ?? props.input.createdAt, intlLocale(locale.value as AppLocale)))
// An initial prompt is already running once it is claimed; only steering waits for confirmation.
const state = computed(() => props.input.state === "delivered" || props.input.state === "pending" ? undefined : props.input.state === "dispatching" && props.input.actualDelivery === "turn_start" ? t("agent.inputInProgress") : t(`agent.inputState.${props.input.state}`))
const steered = computed(() => props.input.state === "delivered" && props.input.actualDelivery === "steer")
const text = computed(() => (props.copyContent ?? props.input.content).flatMap(block => block.type === "text" ? [block.text] : block.type === "resource" && "text" in block.resource ? [block.resource.text] : []).join("\n\n"))
const root = useTemplateRef<HTMLElement>("root")
const reducedMotion = usePreferredReducedMotion()
let animations: SentMessageTransition[] = []
onMounted(() => {
  registerMessageCopyText(root.value, () => text.value)
  queueMicrotask(() => {
    if (props.animateSend ?? !root.value?.parentElement?.nextElementSibling) {
      animations = consumeSentMessageTransition(root.value, reducedMotion.value === "reduce")
    }
  })
})
onScopeDispose(() => { for (const anim of animations) anim.cancel() })
</script>

<template>
  <div ref="root" class="group flex justify-end gap-3 pl-12">
    <div class="flex min-w-0 flex-col items-end gap-1.5">
      <div data-user-message-meta :class="$slots.heading && 'flex-wrap justify-end'" class="flex max-w-full items-center gap-1.5 text-xs text-ui-text-muted">
        <slot name="heading" />
        <template v-if="mcpSender"><span class="font-medium text-ui-text">{{ mcpSender }}</span><span aria-hidden="true">·</span></template>
        <template v-else-if="input.author.userId"><AgentActor :actor="input.author" class="font-medium text-ui-text" /><span aria-hidden="true">·</span></template>
        <template v-else-if="unattributedLabel"><span class="font-medium text-ui-text">{{ unattributedLabel }}</span><span aria-hidden="true">·</span></template>
        <span v-if="steered">{{ t('agent.steered') }}<template v-if="input.dispatcher && (input.dispatcher.userId !== input.author.userId || input.dispatcher.via !== input.author.via)"> · <AgentActor :actor="input.dispatcher" /></template></span>
        <WorkingSpinner v-if="input.state === 'dispatching'" :size="14" :stroke-width="2" />
        <CircleAlert v-else-if="input.state === 'uncertain'" :size="14" :stroke-width="2" class="text-ui-warning" aria-hidden="true" />
        <CircleCheck v-else :size="14" :stroke-width="2" class="text-ui-focus" aria-hidden="true" />
        <span v-if="state">{{ state }}</span>
        <time v-if="time" :datetime="input.deliveredAt ?? input.createdAt">{{ time }}</time>
      </div>
      <slot name="before" />
      <div data-user-message-bubble class="max-w-full rounded-2xl bg-ui-accent/8 px-4 py-2.5 data-[message-sending=true]:pointer-events-none data-[message-sending=true]:relative data-[message-sending=true]:z-30 data-[message-sending=true]:max-w-none data-[message-sending=true]:overflow-hidden data-[message-sending=true]:[will-change:width,height,margin,translate,transform]">
        <AgentContent :content="input.content" :disclosure-id="disclosureId ?? (input.id ? `input-${input.id}` : undefined)" />
        <slot name="attachments" />
      </div>
      <p v-if="input.state === 'uncertain'" class="m-0 max-w-md text-right text-xs text-ui-warning">{{ t('agent.uncertainInput') }}</p>
      <slot name="after" />
      <AgentMessageActions :text="text" :can-quote="canQuote" :can-locate-previous="canLocatePrevious" :always-visible="alwaysShowActions" @quote="emit('quote')" @locate-previous="emit('locatePrevious')" />
    </div>
    <McpActorBadge v-if="mcpSender" data-user-message-avatar :actor="input.author" large class="mt-6 self-start select-none" @dblclick="emit('avatarDblclick')" />
    <UserAvatar v-else-if="input.author.userId" data-user-message-avatar :name="name" :email="email" :size="32" :title="name" class="mt-6 select-none text-xs" @dblclick="emit('avatarDblclick')" />
    <span v-else data-user-message-avatar class="ui-avatar mt-6 h-8 w-8 select-none rounded-full" :title="unattributedLabel || name" aria-hidden="true" @dblclick="emit('avatarDblclick')">
      <User :size="16" :stroke-width="2" />
    </span>
  </div>
</template>
