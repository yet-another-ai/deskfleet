<script setup lang="ts">
import { intlLocale, type AppLocale } from "@deskfleet/client/i18n"
import { Check, CheckCircle2, ChevronDown, MessageSquare, Pencil, Reply, RotateCcw, Trash2, User, X } from "@lucide/vue"
import { MarkdownRender } from "markstream-vue"
import { getActivePinia } from "pinia"
import { CollapsibleRoot } from "reka-ui"
import { computed, nextTick, ref, useId, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/account-session-context.ts"
import { formatMessageTime } from "../../services/agent-format.ts"
import { agentMarkdownParseOptions, createAgentMarkdownParser } from "../../services/agent-markdown.ts"
import { isImeKeyEvent } from "../../services/ime.ts"
import type { CommentMessage, CommentThread } from "../../services/inline-comments.ts"
import { useInlineCommentsStore, type InlineCommentComposerDraft } from "../../stores/inline-comments.ts"
import ProviderIcon from "./ProviderIcon.vue"
import SpringCollapse from "./SpringCollapse.vue"
import UiButton from "./UiButton.vue"
import UserAvatar from "./UserAvatar.vue"

const props = withDefaults(defineProps<{ thread: CommentThread; active?: boolean; focused?: boolean }>(), {
  active: false,
  focused: false,
})

const emit = defineEmits<{
  save: [body: string]
  reply: [body: string]
  edit: [messageId: string, body: string]
  "delete-message": [messageId: string]
  delete: []
  resolve: []
  reopen: []
  cancel: []
  focus: []
}>()

const { t, locale } = useI18n()
const accountSession = useAccountSession()
const inlineComments = getActivePinia() ? useInlineCommentsStore() : undefined
const composerRef = useTemplateRef<HTMLTextAreaElement>("composer")
const localComposer = ref<InlineCommentComposerDraft>({ text: "", editingMessageId: null, replying: false })
const resolvedExpanded = ref(false)

function readComposer(): InlineCommentComposerDraft {
  return inlineComments?.composerDraft(props.thread.id) ?? localComposer.value
}
function writeComposer(patch: Partial<InlineCommentComposerDraft>): void {
  const next = { ...readComposer(), ...patch }
  if (inlineComments) inlineComments.setComposerDraft(props.thread.id, next)
  else localComposer.value = next
}
function clearComposer(): void {
  if (inlineComments) inlineComments.clearComposerDraft(props.thread.id)
  else localComposer.value = { text: "", editingMessageId: null, replying: false }
}

const draftText = computed({
  get: () => readComposer().text,
  set: (text: string) => writeComposer({ text }),
})
const editingMessageId = computed({
  get: () => readComposer().editingMessageId,
  set: (editingMessageId: string | null) => writeComposer({ editingMessageId }),
})
const replying = computed({
  get: () => readComposer().replying,
  set: (value: boolean) => writeComposer({ replying: value }),
})

const isNewDraft = computed(() => props.thread.messages.length === 0)
const isResolved = computed(() => props.thread.status === "resolved")
const bodyOpen = computed(() => !isResolved.value || resolvedExpanded.value)
const showComposer = computed(() => isNewDraft.value || editingMessageId.value !== null || replying.value)
const displayLocale = computed(() => intlLocale(locale.value as AppLocale))
const parseMarkdown = createAgentMarkdownParser(useId())
const parsedBodies = computed(() => new Map(props.thread.messages.map(message => [message.id, parseMarkdown(message.body, true)])))

watch(isResolved, resolved => { if (resolved) resolvedExpanded.value = false })

function userAvatarName(message: CommentMessage): string | undefined {
  return message.authorName || accountSession?.account.value.user?.name || accountSession?.account.value.user?.email || undefined
}
function userAvatarEmail(message: CommentMessage): string | undefined {
  return message.authorEmail ?? accountSession?.account.value.user?.email ?? undefined
}
function authorLabel(message: CommentMessage): string {
  if (message.authorName) return message.authorName
  if (message.author === "user") return accountSession?.account.value.user?.name || t("inlineComments.author.user")
  return t("inlineComments.author.agent")
}
function messageTimestamp(message: CommentMessage): string | undefined {
  return message.sentAt ?? (props.thread.status !== "draft" || message.author === "agent" ? message.createdAt : undefined)
}
function formatTime(message: CommentMessage): string | undefined {
  return formatMessageTime(messageTimestamp(message), displayLocale.value)
}

function focusComposer(): void {
  void nextTick(() => {
    const el = composerRef.value
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  })
}
watch([isNewDraft, () => props.focused], ([fresh, focused]) => { if (fresh && focused) focusComposer() }, { immediate: true })

function startEdit(messageId: string, body: string): void {
  writeComposer({ text: body, editingMessageId: messageId, replying: false })
  focusComposer()
}
function startReply(): void {
  writeComposer({ text: "", editingMessageId: null, replying: true })
  focusComposer()
}
function cancelComposer(): void {
  clearComposer()
  if (isNewDraft.value) { emit("cancel"); return }
}
function submitComposer(): void {
  const body = draftText.value.trim()
  if (!body) return
  if (isNewDraft.value) emit("save", body)
  else if (editingMessageId.value) emit("edit", editingMessageId.value, body)
  else if (replying.value) emit("reply", body)
  clearComposer()
}
function onKeydown(event: KeyboardEvent): void {
  if (isImeKeyEvent(event)) return
  if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelComposer() }
  else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.stopPropagation(); submitComposer() }
}
</script>

<template>
  <article
    data-inline-comment-thread
    :data-thread-id="thread.id"
    :data-thread-status="thread.status"
    :data-thread-active="active ? 'true' : undefined"
    class="overflow-hidden squircle-xl border bg-ui-surface text-xs text-ui-text ui-motion"
    :class="active ? 'border-ui-accent' : 'border-ui-border'"
    @click.stop="emit('focus')"
    @pointerdown.stop
  >
    <CollapsibleRoot :open="bodyOpen" @update:open="resolvedExpanded = $event">
      <header class="flex min-w-0 items-center gap-1.5 px-2.5 py-2">
        <MessageSquare :size="13" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate font-mono text-[11px] font-medium text-ui-text-muted" :title="thread.label" data-inline-comment-label>{{ thread.label }}</span>
        <span v-if="!isNewDraft" class="shrink-0 squircle-sm px-1.5 py-0.5 text-[10px] font-medium" :class="thread.status === 'draft' ? 'bg-ui-accent/15 text-ui-accent' : thread.status === 'resolved' ? 'bg-ui-hover text-ui-text-muted' : 'bg-ui-success/15 text-ui-success'" data-inline-comment-status>{{ t(`inlineComments.status.${thread.status}`) }}</span>
        <UiButton
          v-if="isResolved"
          variant="ghost"
          size="icon"
          class="h-6! w-6!"
          :label="t(resolvedExpanded ? 'inlineComments.hideThread' : 'inlineComments.showThread')"
          :aria-expanded="resolvedExpanded"
          data-inline-comment-expand-resolved
          @click.stop="resolvedExpanded = !resolvedExpanded"
        ><ChevronDown :size="13" class="transition-transform duration-[var(--ui-duration-base)]" :class="resolvedExpanded && 'rotate-180'" aria-hidden="true" /></UiButton>
        <UiButton v-else-if="thread.status === 'submitted'" variant="ghost" size="icon" class="h-6! w-6!" :label="t('inlineComments.resolve')" data-inline-comment-resolve @click.stop="emit('resolve')"><CheckCircle2 :size="12" aria-hidden="true" /></UiButton>
        <UiButton v-if="!isNewDraft" variant="ghost" size="icon" class="h-6! w-6!" :label="t('inlineComments.delete')" data-inline-comment-delete @click.stop="emit('delete')"><Trash2 :size="12" aria-hidden="true" /></UiButton>
        <UiButton v-else variant="ghost" size="icon" class="h-6! w-6!" :label="t('inlineComments.cancel')" data-inline-comment-cancel @click.stop="cancelComposer"><X :size="12" aria-hidden="true" /></UiButton>
      </header>

      <SpringCollapse>
        <div class="flex flex-col gap-2 px-2.5 pb-2.5">
          <ul v-if="thread.messages.length" class="m-0 flex list-none flex-col gap-2.5 p-0" data-inline-comment-messages>
            <li v-for="message in thread.messages" :key="message.id" class="flex items-start gap-2" :data-comment-message-id="message.id" :data-comment-author="message.author">
              <span v-if="message.author === 'agent'" class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-ui-accent/12 text-ui-accent" aria-hidden="true" data-inline-comment-avatar>
                <ProviderIcon :icon="message.providerIcon" :template="message.providerTemplate" :size="13" />
              </span>
              <UserAvatar
                v-else-if="userAvatarName(message)"
                :name="userAvatarName(message)!"
                :email="userAvatarEmail(message)"
                :size="20"
                data-inline-comment-avatar
              />
              <span v-else class="ui-avatar h-5 w-5 rounded-full" aria-hidden="true" data-inline-comment-avatar>
                <User :size="12" :stroke-width="2" />
              </span>
              <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                <div class="flex min-h-5 items-center justify-between gap-1.5 text-[11px] leading-4 text-ui-text-muted">
                  <div class="flex min-w-0 items-center gap-1.5">
                    <span class="truncate font-medium" :class="message.author === 'agent' ? 'text-ui-accent' : 'text-ui-text'">{{ authorLabel(message) }}</span>
                    <time
                      v-if="formatTime(message)"
                      :datetime="messageTimestamp(message)"
                      class="shrink-0 text-ui-text-faint"
                      data-inline-comment-time
                    >{{ formatTime(message) }}</time>
                  </div>
                  <div v-if="message.author === 'user' && editingMessageId !== message.id" class="flex shrink-0 items-center gap-0.5">
                    <UiButton variant="ghost" size="icon" class="h-5! w-5!" :label="t('inlineComments.edit')" data-inline-comment-edit @click.stop="startEdit(message.id, message.body)"><Pencil :size="11" aria-hidden="true" /></UiButton>
                    <UiButton v-if="thread.messages.length > 1" variant="ghost" size="icon" class="h-5! w-5!" :label="t('inlineComments.deleteMessage')" data-inline-comment-delete-message @click.stop="emit('delete-message', message.id)"><Trash2 :size="11" aria-hidden="true" /></UiButton>
                  </div>
                </div>
                <div
                  v-if="editingMessageId !== message.id"
                  class="ui-markdown min-w-0 leading-5 text-ui-text"
                  data-inline-comment-body
                >
                  <MarkdownRender
                    :nodes="parsedBodies.get(message.id) ?? []"
                    :final="true"
                    :parse-options="agentMarkdownParseOptions"
                    :smooth-streaming="false"
                    :batch-rendering="false"
                    :typewriter="false"
                    :fade="false"
                  />
                </div>
              </div>
            </li>
          </ul>

          <div v-if="showComposer" class="flex flex-col gap-2" data-inline-comment-editor>
            <textarea
              ref="composer"
              v-model="draftText"
              rows="2"
              data-inline-comment-input
              :aria-label="t('inlineComments.inputLabel', { location: thread.label })"
              :placeholder="t(replying ? 'inlineComments.replyPlaceholder' : 'inlineComments.placeholder')"
              class="ui-input block max-h-40 min-h-14 resize-y squircle-lg text-xs placeholder:text-ui-text-faint"
              @keydown="onKeydown"
            />
            <div class="flex items-center justify-end gap-1.5">
              <UiButton variant="ghost" size="sm" data-inline-comment-cancel @click.stop="cancelComposer">{{ t("inlineComments.cancel") }}</UiButton>
              <UiButton variant="primary" size="sm" :disabled="!draftText.trim()" data-inline-comment-save @click.stop="submitComposer">
                <Check :size="13" aria-hidden="true" /><span>{{ t(replying ? "inlineComments.reply" : "inlineComments.save") }}</span>
              </UiButton>
            </div>
          </div>

          <div v-else-if="thread.status === 'submitted' || isResolved" class="-mr-2 flex items-center justify-between gap-2 pl-5 pt-0.5">
            <UiButton variant="ghost" size="sm" class="text-xs" data-inline-comment-start-reply @click.stop="startReply">
              <Reply :size="12" aria-hidden="true" /><span>{{ t("inlineComments.reply") }}</span>
            </UiButton>
            <UiButton v-if="isResolved" variant="ghost" size="sm" class="text-xs" data-inline-comment-reopen @click.stop="emit('reopen')">
              <RotateCcw :size="12" aria-hidden="true" /><span>{{ t("inlineComments.reopen") }}</span>
            </UiButton>
          </div>
        </div>
      </SpringCollapse>
    </CollapsibleRoot>
  </article>
</template>
