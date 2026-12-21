<script lang="ts">
export const SEASONAL_APP_ICON_PROMPT_STORAGE_KEY = "deskfleet.seasonal-app-icon-prompt"
</script>

<script setup lang="ts">
import type { AppIconApi, AppIconState, AppIconVariant } from "@deskfleet/client/app-icon"
import { useEventListener, useStorage } from "@vueuse/core"
import { DialogDescription, DialogTitle } from "reka-ui"
import { computed, onMounted, ref, shallowRef, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import { appIconApiKey, useOptionalPluginService } from "../../sdk/index.ts"
import { desiredSeasonalAppIcon, seasonalIconPromptToken } from "../../services/seasonal.ts"
import BrandLogo from "./BrandLogo.vue"
import ErrorNotice from "./ErrorNotice.vue"
import UiButton from "./UiButton.vue"
import UiDialog from "./UiDialog.vue"

const props = defineProps<{
  /** Optional override for tests and stories. */
  api?: AppIconApi
  /** Optional clock override for deterministic tests. */
  now?: () => Date
}>()

const { t } = useI18n()
const injectedApi = useOptionalPluginService(appIconApiKey)
const api = computed(() => props.api ?? injectedApi)
const dismissedTokens = useStorage<string[]>(SEASONAL_APP_ICON_PROMPT_STORAGE_KEY, [], undefined, {
  writeDefaults: false,
})

const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const prompt = shallowRef<{ target: AppIconVariant; token: string; mayRestart: boolean } | null>(null)
const pending = ref(false)
const error = shallowRef<unknown>()
let checking = false

function rememberToken(token: string): void {
  if (!dismissedTokens.value.includes(token)) {
    dismissedTokens.value = [...dismissedTokens.value, token]
  }
}

async function checkPrompt(): Promise<void> {
  const iconApi = api.value
  if (!iconApi || checking || prompt.value) return
  checking = true
  try {
    const state: AppIconState = await iconApi.get()
    if (!state.supported) return
    const currentDate = props.now ? props.now() : new Date()
    const target = desiredSeasonalAppIcon(currentDate)
    if (state.current === target) return
    const token = seasonalIconPromptToken(target, currentDate)
    if (dismissedTokens.value.includes(token)) return
    error.value = undefined
    prompt.value = { target, token, mayRestart: Boolean(state.mayRestart) }
  } catch {
    // Non-critical seasonal prompt: ignore bridge errors silently.
  } finally {
    checking = false
  }
}

function dismiss(): void {
  if (pending.value) return
  if (prompt.value) rememberToken(prompt.value.token)
  dialog.value?.close()
}

function onClosed(): void {
  if (prompt.value) rememberToken(prompt.value.token)
  prompt.value = null
  error.value = undefined
}

async function confirm(): Promise<void> {
  const active = prompt.value
  const iconApi = api.value
  if (!active || !iconApi || pending.value) return
  pending.value = true
  error.value = undefined
  try {
    await iconApi.set(active.target)
    rememberToken(active.token)
    dialog.value?.close()
  } catch (reason) {
    error.value = reason
  } finally {
    pending.value = false
  }
}

const title = computed(() => prompt.value?.target === "christmas"
  ? t("seasonalAppIcon.christmasTitle")
  : t("seasonalAppIcon.restoreTitle"))

const description = computed(() => {
  const active = prompt.value
  if (!active) return ""
  const base = active.target === "christmas"
    ? t("seasonalAppIcon.christmasDescription")
    : t("seasonalAppIcon.restoreDescription")
  return active.mayRestart ? `${base} ${t("seasonalAppIcon.androidRestartNote")}` : base
})

const confirmLabel = computed(() => prompt.value?.target === "christmas"
  ? t("seasonalAppIcon.christmasConfirm")
  : t("seasonalAppIcon.restoreConfirm"))

const dismissLabel = computed(() => prompt.value?.target === "christmas"
  ? t("seasonalAppIcon.christmasDismiss")
  : t("seasonalAppIcon.restoreDismiss"))

onMounted(() => { void checkPrompt() })
useEventListener(typeof document === "undefined" ? undefined : document, "visibilitychange", () => {
  if (typeof document !== "undefined" && !document.hidden) void checkPrompt()
})
</script>

<template>
  <UiDialog
    v-if="prompt"
    ref="dialog"
    data-seasonal-app-icon-dialog
    class="w-[24rem]"
    described
    :prevent-close="pending"
    @close="onClosed"
  >
    <div class="mb-4 flex justify-center">
      <BrandLogo :size="64" :christmas="prompt.target === 'christmas'" decorative />
    </div>
    <DialogTitle class="ui-dialog-title text-center">{{ title }}</DialogTitle>
    <DialogDescription class="ui-dialog-description text-center">{{ description }}</DialogDescription>
    <ErrorNotice v-if="error" :error="error" class="mt-4" />
    <div class="ui-dialog-actions">
      <UiButton type="button" data-seasonal-icon-dismiss :disabled="pending" @click="dismiss">{{ dismissLabel }}</UiButton>
      <UiButton type="button" variant="primary" data-seasonal-icon-confirm :disabled="pending" @click="confirm">{{ confirmLabel }}</UiButton>
    </div>
  </UiDialog>
</template>
