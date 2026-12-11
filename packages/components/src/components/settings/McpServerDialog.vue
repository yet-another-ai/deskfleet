<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import { Plus, Trash2 } from "@lucide/vue"
import { DialogTitle } from "reka-ui"
import { computed, onBeforeUnmount, ref, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type { McpHttpProtocol, McpServerConfig, McpServerInput } from "@deskfleet/client/mcp-servers"
import UiDialog from "../common/UiDialog.vue"
import UiSelect from "../common/UiSelect.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import { formatMcpHttpProtocol } from "./mcp-transport.ts"

const props = defineProps<{ initial?: McpServerConfig; disabled?: boolean; save(server: McpServerInput): Promise<void> }>()
const emit = defineEmits<{ close: [] }>()
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const { t } = useI18n()
const name = ref(props.initial?.name ?? "")
const enabled = ref(props.initial?.enabled ?? true)
const transport = ref<McpServerInput["transport"]>(props.initial?.transport ?? "stdio")
const protocol = ref<McpHttpProtocol>(props.initial?.transport === "http" ? (props.initial.protocol ?? "auto") : "auto")
const advancedOpen = ref(protocol.value !== "auto")
const command = ref(props.initial?.transport === "stdio" ? props.initial.command : "")
const args = ref(props.initial?.transport === "stdio" ? [...props.initial.args] : [])
const initialUrl = props.initial?.transport === "http" ? props.initial.url : undefined
const initialHeaders = props.initial?.transport === "http" ? props.initial.headers : undefined
const url = ref(initialUrl ?? "")
interface Pair { key: string; value: string }
const pairs = (values: Record<string, string>): Pair[] => Object.entries(values).map(([key, value]) => ({ key, value }))
const env = ref<Pair[]>(props.initial?.transport === "stdio" ? pairs(props.initial.env) : [])
const headers = ref<Pair[]>(props.initial?.transport === "http" ? pairs(props.initial.headers) : [])
const entries = computed(() => transport.value === "stdio" ? env.value : headers.value)
const detectedProtocol = computed(() => props.initial?.transport === "http" ? props.initial.detectedProtocol : undefined)
function sameHeaderPairs(values: Pair[], initial: Record<string, string> | undefined): boolean {
  if (!initial || values.length !== Object.keys(initial).length) return false
  const seen = new Set<string>()
  for (const entry of values) {
    const key = entry.key.trim()
    const normalized = key.toLowerCase()
    if (!key || seen.has(normalized) || !Object.hasOwn(initial, key) || initial[key] !== entry.value) return false
    seen.add(normalized)
  }
  return true
}
const urlHint = computed(() => {
  if (protocol.value !== "auto") return t("mcpServers.fixedProtocolHint", { protocol: formatMcpHttpProtocol(protocol.value, t) })
  if (detectedProtocol.value && url.value.trim() === initialUrl && sameHeaderPairs(headers.value, initialHeaders)) {
    return t("mcpServers.detectedProtocol", { protocol: formatMcpHttpProtocol(detectedProtocol.value, t) })
  }
  return t("mcpServers.urlHint")
})
function onAdvancedToggle(event: Event): void {
  advancedOpen.value = (event.target as HTMLDetailsElement).open
}
const transportOptions = [{ value: "stdio", label: "stdio" }, { value: "http", label: "HTTP" }]
const protocolOptions = computed(() => [
  { value: "auto", label: t("mcpServers.protocolAuto") },
  { value: "streamable-http", label: "Streamable HTTP" },
  { value: "sse", label: t("mcpServers.protocolSse") },
])
const saving = ref(false)
const error = ref<string>()
const readOnly = computed(() => !!props.initial?.builtIn)
const blocked = computed(() => saving.value || props.disabled || readOnly.value)
const valid = computed(() => {
  const trimmedName = name.value.trim()
  return !readOnly.value && !!trimmedName && !["deskfleet", "auv"].includes(trimmedName.toLowerCase())
    && !!(transport.value === "stdio" ? command.value.trim() : url.value.trim())
    && entries.value.every(entry => entry.key.trim())
})
let disposed = false
onBeforeUnmount(() => { disposed = true })
function close(): void { if (!saving.value) dialog.value?.close() }
function settings(): Record<string, string> {
  const keys = entries.value.map(entry => transport.value === "stdio" ? entry.key.trim() : entry.key.trim().toLowerCase())
  if (new Set(keys).size !== keys.length) throw new Error(t("mcpServers.duplicateKey"))
  return Object.fromEntries(entries.value.map(entry => [entry.key.trim(), entry.value]))
}
async function submit(): Promise<void> {
  if (blocked.value || !valid.value) return
  error.value = undefined
  try {
    const common = { name: name.value.trim(), enabled: enabled.value }
    const input: McpServerInput = transport.value === "stdio"
      ? { ...common, transport: "stdio", command: command.value.trim(), args: [...args.value], env: settings() }
      : {
        ...common,
        transport: "http",
        url: url.value.trim(),
        headers: settings(),
        ...(protocol.value !== "auto" ? { protocol: protocol.value } : {}),
      }
    saving.value = true
    await props.save(input)
    if (!disposed) dialog.value?.close()
  } catch (reason) { if (!disposed) error.value = reason instanceof Error ? reason.message : String(reason) }
  finally { if (!disposed) saving.value = false }
}
</script>

<template>
  <UiDialog ref="dialog" class="w-[36rem]" :prevent-close="saving" @close="emit('close')">
    <form class="flex flex-col gap-4" @submit.prevent="submit">
      <DialogTitle class="ui-dialog-title">{{ t(initial ? 'mcpServers.edit' : 'mcpServers.add') }}</DialogTitle>
      <label class="flex flex-col gap-1.5 text-sm">{{ t('mcpServers.name') }}<input v-model="name" name="mcp-name" class="ui-input" maxlength="128" required autofocus :disabled="blocked" autocomplete="off" /></label>
      <label class="flex flex-col gap-1.5 text-sm">{{ t('mcpServers.transport') }}
        <UiSelect v-model="transport" name="mcp-transport" :aria-label="t('mcpServers.transport')" :disabled="blocked" :options="transportOptions" />
      </label>
      <template v-if="transport === 'stdio'">
        <label class="flex flex-col gap-1.5 text-sm">{{ t('mcpServers.command') }}<input v-model="command" name="mcp-command" class="ui-input font-mono text-xs" required :disabled="blocked" autocomplete="off" :spellcheck="false" /><span class="text-xs text-ui-text-muted">{{ t('mcpServers.commandHint') }}</span></label>
        <div class="flex flex-col gap-2" role="group" :aria-label="t('mcpServers.arguments')">
          <div class="flex items-center justify-between gap-3"><span class="text-sm">{{ t('mcpServers.arguments') }}</span><UiButton variant="ghost" size="sm" type="button" class="cursor-pointer hover:bg-ui-hover disabled:op-50" data-mcp-add-arg :disabled="blocked" @click="args.push('')"><Plus :size="13" aria-hidden="true" />{{ t('mcpServers.addArgument') }}</UiButton></div>
          <div v-for="(_, index) in args" :key="index" class="flex gap-2">
            <input v-model="args[index]" :name="`mcp-argument-${index}`" :aria-label="t('mcpServers.argumentNumber', { n: index + 1 })" class="ui-input font-mono text-xs" :disabled="blocked" autocomplete="off" :spellcheck="false" />
            <UiButton type="button" class="px-2" :aria-label="t('mcpServers.removeArgument', { n: index + 1 })" :disabled="blocked" @click="args.splice(index, 1)"><Trash2 :size="14" aria-hidden="true" /></UiButton>
          </div>
        </div>
      </template>
      <label v-else class="flex flex-col gap-1.5 text-sm">{{ t('mcpServers.url') }}
        <input v-model="url" name="mcp-url" class="ui-input font-mono text-xs" type="url" required :disabled="blocked" autocomplete="off" autocorrect="off" autocapitalize="none" :spellcheck="false" placeholder="https://example.com/mcp" />
        <span class="text-xs text-ui-text-muted">{{ urlHint }}</span>
      </label>
      <div class="flex flex-col gap-2" role="group" :aria-label="t(transport === 'stdio' ? 'mcpServers.environment' : 'mcpServers.headers')">
        <div class="flex items-center justify-between gap-3"><span class="text-sm">{{ t(transport === 'stdio' ? 'mcpServers.environment' : 'mcpServers.headers') }}</span><UiButton variant="ghost" size="sm" type="button" class="cursor-pointer hover:bg-ui-hover disabled:op-50" data-mcp-add-pair :disabled="blocked" @click="entries.push({ key: '', value: '' })"><Plus :size="13" aria-hidden="true" />{{ t('mcpServers.addEntry') }}</UiButton></div>
        <div v-for="(entry, index) in entries" :key="index" class="flex gap-2">
          <input v-model="entry.key" :name="`mcp-key-${index}`" :aria-label="t('mcpServers.keyNumber', { n: index + 1 })" :placeholder="t('mcpServers.key')" class="ui-input flex-1 font-mono text-xs" required :disabled="blocked" autocomplete="off" :spellcheck="false" />
          <input v-model="entry.value" :name="`mcp-value-${index}`" :aria-label="t('mcpServers.valueNumber', { n: index + 1 })" :placeholder="t('mcpServers.value')" class="ui-input flex-[1.4] font-mono text-xs" :disabled="blocked" autocomplete="off" :spellcheck="false" />
          <UiButton type="button" class="px-2" :aria-label="t('mcpServers.removeEntry', { n: index + 1 })" :disabled="blocked" @click="entries.splice(index, 1)"><Trash2 :size="14" aria-hidden="true" /></UiButton>
        </div>
      </div>
      <details v-if="transport === 'http'" :open="advancedOpen" class="border-t border-ui-border pt-3" data-mcp-advanced @toggle="onAdvancedToggle">
        <summary class="cursor-pointer text-xs font-medium text-ui-text-muted">{{ t('mcpServers.advanced') }}</summary>
        <label class="mt-3 flex flex-col gap-1.5 text-sm">{{ t('mcpServers.httpProtocol') }}
          <UiSelect v-model="protocol" name="mcp-protocol" :aria-label="t('mcpServers.httpProtocol')" :disabled="blocked" :options="protocolOptions" />
          <span class="text-xs text-ui-text-muted">{{ t('mcpServers.httpProtocolHint') }}</span>
        </label>
      </details>
      <label class="flex items-center gap-2 text-sm"><UiCheckbox v-model="enabled" name="mcp-enabled" :disabled="blocked" />{{ t('mcpServers.enabled') }}</label>
      <p class="m-0 text-xs leading-5 text-ui-text-muted">{{ t('mcpServers.appliesNext') }}</p>
      <p v-if="error" role="alert" class="m-0 text-sm text-ui-danger">{{ error }}</p>
      <div class="ui-dialog-actions mt-1"><UiButton type="button" :disabled="saving" @click="close">{{ t(readOnly ? 'common.close' : 'catalog.cancel') }}</UiButton><UiButton v-if="!readOnly" variant="primary" type="submit" :loading="saving" data-mcp-save :disabled="blocked || !valid">{{ t(saving ? 'catalog.saving' : 'catalog.save') }}</UiButton></div>
    </form>
  </UiDialog>
</template>
