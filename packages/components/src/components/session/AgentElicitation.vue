<script setup lang="ts">
import { vSpringEnter } from "../../directives/spring.ts"
import UiButton from "../common/UiButton.vue"
import { CircleHelp } from "@lucide/vue"
import { watchImmediate } from "@vueuse/core"
import { computed, ref } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentElicitation } from "@deskfleet/protocol/agent"
import { elicitationUrl, validateElicitationResponse } from "@deskfleet/protocol/agent-elicitation"
import { cursorPlanApproval } from "@deskfleet/protocol/agents/cursor"
import { grokPlanInterview, grokPlanOutcome } from "@deskfleet/protocol/agents/grok"
import { elicitationContent, elicitationDefaults, elicitationForm, elicitationInputType, type ElicitationField, type ElicitationValue } from "../../services/agent-elicitation.ts"
import { isImeKeyEvent } from "../../services/ime.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import AgentActor from "./AgentActor.vue"
import AgentPlanApproval from "./AgentPlanApproval.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import { RadioGroupIndicator, RadioGroupItem, RadioGroupRoot } from "reka-ui"

const props = defineProps<{ elicitation: AgentElicitation; disabled?: boolean }>()
const emit = defineEmits<{ answered: [] }>()
const { t } = useI18n()
const agents = useAgentSessionsStore()
const plan = computed(() => cursorPlanApproval(props.elicitation.request))
const interview = computed(() => grokPlanInterview(props.elicitation.request))
const interviewOutcome = computed(() => grokPlanOutcome(props.elicitation.response))
const form = computed(() => elicitationForm(props.elicitation.request))
const url = computed(() => elicitationUrl(props.elicitation.request))
const pending = computed(() => props.elicitation.state === "pending")
const operation = computed(() => Object.values(agents.operations).find(operation => operation.sessionId === props.elicitation.sessionId && operation.method === "_deskfleet/elicitation/respond" && operation.params.elicitationId === props.elicitation.id))
const disabled = computed(() => props.disabled || !pending.value || !!operation.value)
const supported = computed(() => !!url.value || !!form.value && form.value.fields.every(field => ["string", "boolean", "number", "integer", "array"].includes(field.type)))
const draft = computed(() => agents.elicitationDrafts[props.elicitation.id] ?? {})
const formElement = ref<HTMLFormElement | null>(null)
const invalid = ref(false)
const failed = ref(false)
watchImmediate(() => [props.elicitation.id, props.elicitation.state], () => {
  invalid.value = false
  failed.value = false
  if (plan.value) return
  if (pending.value) agents.elicitationDrafts[props.elicitation.id] ??= elicitationDefaults(form.value?.fields ?? [])
  else delete agents.elicitationDrafts[props.elicitation.id]
})

function setValue(id: string, value: ElicitationValue): void {
  if (disabled.value) return
  agents.elicitationDrafts[props.elicitation.id]![id] = value
  invalid.value = false
}
function clearValue(id: string): void {
  if (!disabled.value) delete agents.elicitationDrafts[props.elicitation.id]![id]
}
function selectMany(id: string, value: string, checked: boolean): void {
  const current = draft.value[id]
  const selected = Array.isArray(current) ? current : []
  setValue(id, checked ? [...selected, value] : selected.filter(item => item !== value))
}
function selected(id: string, value: string): boolean {
  const current = draft.value[id]
  return Array.isArray(current) && current.includes(value)
}
async function respond(action: "accept" | "decline" | "cancel"): Promise<void> {
  if (disabled.value) return
  failed.value = false
  let response: NonNullable<AgentElicitation["response"]> = { action }
  if (action === "accept") {
    if (!supported.value) return
    try {
      response = validateElicitationResponse(props.elicitation.request, url.value ? { action } : { action, content: elicitationContent(form.value!.fields, draft.value) })
    } catch {
      invalid.value = true
      formElement.value?.reportValidity()
      return
    }
  }
  try { await agents.respondToElicitation(props.elicitation.sessionId, props.elicitation.id, response); emit("answered") }
  catch { failed.value = true }
}
function openUrl(event: MouseEvent): void {
  if (disabled.value || !url.value) { event.preventDefault(); return }
  // The anchor opens only on this consent click, never on receipt or completion.
  void respond("accept")
}
async function interviewAction(outcome: "chat_about_this" | "skip_interview"): Promise<void> {
  if (disabled.value) return
  failed.value = false
  try {
    await agents.respondToElicitation(props.elicitation.sessionId, props.elicitation.id, {
      action: "accept", _meta: { deskfleet: { grokOutcome: outcome } },
    })
    emit("answered")
  } catch { failed.value = true }
}
const status = computed(() => props.elicitation.state === "cancelled" || props.elicitation.response?.action === "cancel" ? "cancelled"
  : props.elicitation.response?.action === "decline" ? "declined"
  : url.value ? props.elicitation.completedAt ? "completed" : "awaitingCompletion" : "answered")
const answers = computed(() => {
  const response = props.elicitation.response
  if (response?.action !== "accept" || !response.content || typeof response.content !== "object") return []
  const content = response.content as Record<string, unknown>
  return (form.value?.fields ?? []).filter(field => !field.secret && field.id in content).map(field => ({ id: field.id, title: field.title, text: displayAnswer(field, content[field.id]) }))
})
function displayAnswer(field: ElicitationField, value: unknown): string {
  if (typeof value === "boolean") return t(value ? "agent.questions.yes" : "agent.questions.no")
  const label = (item: unknown) => field.choices.find(choice => choice.value === item)?.title ?? String(item)
  return Array.isArray(value) ? value.map(label).join(", ") : label(value)
}
function onFormKeydown(event: KeyboardEvent): void {
  if (isImeKeyEvent(event) && (event.key === "Enter" || event.key === "Escape")) event.preventDefault()
}
</script>

<template>
  <AgentPlanApproval v-if="plan" :elicitation="elicitation" :plan="plan" :disabled="disabled" @answered="emit('answered')" />
  <section v-spring-enter v-else class="ui-rise-in select-text rounded-xl border border-ui-border bg-ui-surface p-4 text-sm" data-testid="agent-elicitation" :data-elicitation-id="elicitation.id" :aria-label="t('agent.questions.title')">
    <p class="m-0 mb-2 flex items-center gap-2 font-medium"><CircleHelp :size="16" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" /><span>{{ t(pending ? url ? 'agent.questions.urlTitle' : 'agent.questions.title' : `agent.questions.${status}`) }}<template v-if="!pending && elicitation.actor"> · <AgentActor :actor="elicitation.actor" /></template></span></p>
    <p class="m-0 whitespace-pre-wrap break-words">{{ elicitation.request.message }}</p>
    <form v-if="pending" ref="formElement" class="mt-4 flex flex-col gap-4" @submit.prevent="respond('accept')" @keydown="onFormKeydown">
      <div v-if="url" class="flex flex-col gap-2">
        <p class="m-0 font-medium break-all" data-testid="elicitation-host">{{ url.host }}</p>
        <p class="m-0 text-ui-text-muted">{{ t('agent.questions.urlConsent', { host: url.host }) }}</p>
      </div>
      <template v-if="form">
        <p v-if="form.title" class="m-0 font-medium">{{ form.title }}</p>
        <p v-if="form.description" class="m-0 text-ui-text-muted">{{ form.description }}</p>
        <fieldset v-for="field in form.fields" :key="field.id" :disabled="disabled" class="m-0 min-w-0 border-0 p-0">
          <legend class="mb-1 max-w-full break-words p-0 font-medium">{{ field.title }} <span class="text-xs font-normal text-ui-text-muted">{{ t(field.required ? 'agent.questions.required' : 'agent.questions.optional') }}</span></legend>
          <p v-if="field.description" class="m-0 mb-2 whitespace-pre-wrap text-ui-text-muted">{{ field.description }}</p>
          <RadioGroupRoot v-if="field.type === 'boolean'" :model-value="typeof draft[field.id] === 'boolean' ? String(draft[field.id]) : ''" :name="field.id" :aria-label="field.title" :required="field.required" :disabled="disabled" class="flex flex-wrap gap-3" @update:model-value="setValue(field.id, $event === 'true')">
            <RadioGroupItem v-for="value in [true, false]" :key="String(value)" :value="String(value)" class="inline-flex cursor-pointer items-center gap-2 disabled:cursor-default disabled:op-50">
              <span class="ui-radio"><RadioGroupIndicator class="ui-radio-dot" /></span>{{ t(value ? 'agent.questions.yes' : 'agent.questions.no') }}
            </RadioGroupItem>
          </RadioGroupRoot>
          <div v-else-if="field.type === 'array' && field.choices.length && !field.secret" class="flex flex-col gap-2">
            <label v-for="choice in field.choices" :key="choice.value" class="flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 ui-motion" :class="selected(field.id, choice.value) ? 'border-ui-accent/60 bg-ui-accent/6 hover:bg-ui-accent/12' : 'border-ui-border hover:border-ui-border-strong hover:bg-ui-hover'">
              <UiCheckbox :name="field.id" :value="choice.value" :model-value="selected(field.id, choice.value)" :disabled="disabled" class="mt-1" @update:model-value="selectMany(field.id, choice.value, $event)" />
              <span class="min-w-0"><span class="block break-words">{{ choice.title }}</span><span v-if="choice.description" class="mt-0.5 block whitespace-pre-wrap text-xs text-ui-text-muted">{{ choice.description }}</span></span>
            </label>
          </div>
          <RadioGroupRoot v-else-if="field.choices.length && !field.secret" :model-value="String(draft[field.id] ?? '')" :name="field.id" :aria-label="field.title" :required="field.required" :disabled="disabled" class="flex flex-col gap-2" @update:model-value="setValue(field.id, String($event))">
            <RadioGroupItem v-for="choice in field.choices" :key="choice.value" :value="choice.value" class="flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-left ui-motion disabled:cursor-default disabled:op-50" :class="draft[field.id] === choice.value ? 'border-ui-accent/60 bg-ui-accent/6 hover:bg-ui-accent/12' : 'border-ui-border hover:border-ui-border-strong hover:bg-ui-hover'">
              <span class="ui-radio mt-1"><RadioGroupIndicator class="ui-radio-dot" /></span>
              <span class="min-w-0"><span class="block break-words">{{ choice.title }}</span><span v-if="choice.description" class="mt-0.5 block whitespace-pre-wrap text-xs text-ui-text-muted">{{ choice.description }}</span></span>
            </RadioGroupItem>
          </RadioGroupRoot>
          <input v-else-if="['string', 'number', 'integer'].includes(field.type)" :type="elicitationInputType(field)" :name="field.id" :aria-label="field.title" :value="draft[field.id] ?? ''" :required="field.required" :min="field.minimum" :max="field.maximum" :minlength="field.minLength" :maxlength="field.maxLength" :pattern="field.pattern" :step="field.type === 'integer' ? 1 : 'any'" :autocomplete="field.secret ? 'off' : undefined" class="ui-input text-sm" @input="setValue(field.id, ($event.target as HTMLInputElement).value)" />
          <p v-else class="m-0 text-ui-text-muted">{{ t('agent.questions.unsupported') }}</p>
          <button v-if="!field.required && draft[field.id] !== undefined" type="button" class="mt-1 cursor-pointer text-xs text-ui-text-muted ui-motion hover:text-ui-text disabled:cursor-default" @click="clearValue(field.id)">{{ t('agent.questions.clear') }}</button>
        </fieldset>
      </template>
      <p v-if="!supported" class="m-0 text-ui-text-muted">{{ t(elicitation.request.mode === 'url' ? 'agent.questions.unsupportedUrl' : 'agent.questions.unsupported') }}</p>
      <p v-if="invalid" role="alert" class="m-0 text-ui-danger">{{ t('agent.questions.invalid') }}</p>
      <p v-if="failed || operation?.error" role="alert" class="m-0 text-ui-warning">{{ t('agent.operationPending') }}</p>
      <div class="flex flex-wrap justify-end gap-2">
        <UiButton v-if="interview" type="button" data-testid="elicitation-chat-plan" :disabled="disabled" @click="interviewAction('chat_about_this')">{{ t('agent.protocol.chatAboutPlan') }}</UiButton>
        <UiButton v-if="interview" type="button" data-testid="elicitation-skip-interview" :disabled="disabled" @click="interviewAction('skip_interview')">{{ t('agent.protocol.skipInterview') }}</UiButton>
        <UiButton type="button" data-testid="elicitation-cancel" :disabled="disabled" @click="respond('cancel')">{{ t('agent.questions.cancel') }}</UiButton>
        <UiButton type="button" data-testid="elicitation-decline" :disabled="disabled" @click="respond('decline')">{{ t('agent.questions.decline') }}</UiButton>
        <a v-if="url" :href="disabled ? undefined : url.href" target="_blank" rel="noopener noreferrer" data-testid="elicitation-open-url" class="ui-button-primary" :aria-disabled="disabled" :tabindex="disabled ? -1 : undefined" @click="openUrl">{{ t('agent.questions.openUrl', { host: url.host }) }}</a>
        <UiButton v-else variant="primary" type="submit" data-testid="elicitation-submit" :disabled="disabled || !supported">{{ t(operation ? 'agent.questions.sending' : 'agent.questions.submit') }}</UiButton>
      </div>
    </form>
    <a v-else-if="url && elicitation.response?.action === 'accept' && !elicitation.completedAt" :href="url.href" target="_blank" rel="noopener noreferrer" class="ui-button mt-3" data-testid="elicitation-reopen-url">{{ t('agent.questions.openUrl', { host: url.host }) }}</a>
    <p v-else-if="interviewOutcome" class="m-0 mt-3" data-testid="elicitation-interview-outcome">{{ t(interviewOutcome === 'chat_about_this' ? 'agent.protocol.chatAboutPlan' : 'agent.protocol.skipInterview') }}</p>
    <dl v-else-if="answers.length" class="m-0 mt-3 flex flex-col gap-2">
      <div v-for="answer in answers" :key="answer.id"><dt class="text-xs text-ui-text-muted">{{ answer.title }}</dt><dd class="m-0 whitespace-pre-wrap break-words">{{ answer.text }}</dd></div>
    </dl>
  </section>
</template>
