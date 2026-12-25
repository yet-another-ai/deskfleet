<script setup lang="ts">
import { defineComponent, h, ref } from "vue"
import { useI18n } from "vue-i18n"
import ErrorNotice from "./ErrorNotice.vue"
import UiButton from "./UiButton.vue"

const defaultError = "The remote operation could not be completed.\nConnection closed before the response arrived."
const longDetailsError = `Capture failed: ${"diagnostic".repeat(100)}\n${"Additional diagnostic line\n".repeat(40)}`

const DesktopConnectionNotice = defineComponent({
  setup() {
    const { t } = useI18n()
    return () => h("div", { class: "max-w-md" }, [
      h(ErrorNotice, {
        error: "Capture failed: DXGI_ERROR_ACCESS_LOST\nThe desktop session is locked.",
        title: t("errors.desktopConnectionTitle"),
        description: t("errors.desktopUnlockHint"),
      }),
    ])
  },
})

const RetryNotice = defineComponent({
  setup() {
    const { t } = useI18n()
    const failed = ref(true)
    return () => h("div", { class: "max-w-md" }, [
      failed.value
        ? h(ErrorNotice, { error: defaultError }, {
            default: () => h(UiButton, {
              size: "sm",
              onClick: () => { failed.value = false },
            }, {
              default: () => t("errors.retry"),
            }),
          })
        : h("p", { role: "status" }, "Recovered"),
    ])
  },
})
</script>

<template>
  <Story title="Foundational/Feedback/ErrorNotice">
    <Variant title="Generic">
      <div class="max-w-md">
        <ErrorNotice :error="defaultError" />
      </div>
    </Variant>

    <Variant title="Desktop Connection" auto-props-disabled>
      <DesktopConnectionNotice />
    </Variant>

    <Variant title="Relay Free Plan">
      <div class="max-w-md">
        <ErrorNotice :error="defaultError" relay-denied-reason="free_plan" />
      </div>
    </Variant>

    <Variant title="Relay Allowance">
      <div class="max-w-md">
        <ErrorNotice :error="defaultError" relay-denied-reason="turn_quota_exhausted" />
      </div>
    </Variant>

    <Variant title="Relay Unavailable">
      <div class="max-w-md">
        <ErrorNotice :error="defaultError" relay-denied-reason="metering_unavailable" />
      </div>
    </Variant>

    <Variant title="Long Details">
      <div class="max-w-md">
        <ErrorNotice :error="longDetailsError" />
      </div>
    </Variant>

    <Variant title="With Retry" auto-props-disabled>
      <RetryNotice />
    </Variant>
  </Story>
</template>
