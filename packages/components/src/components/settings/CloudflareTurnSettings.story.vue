<script setup lang="ts">
import { defineComponent, h, type PropType } from "vue"
import type { CloudflareTurnSettings as Settings, SiteAdministrationApi } from "@deskfleet/client/central"
import CloudflareTurnSettings from "./CloudflareTurnSettings.vue"

type Mode = "configured" | "disabled" | "error"

function createApi(enabled: boolean): Pick<SiteAdministrationApi, "cloudflareTurnSettings" | "updateCloudflareTurnSettings"> {
  let settings: Settings = {
    enabled,
    accountId: enabled ? "your-cloudflare-account" : "",
    keyId: enabled ? "your-turn-key" : "",
    apiTokenConfigured: enabled,
    analyticsTokenConfigured: enabled,
  }
  return {
    async cloudflareTurnSettings() {
      return { ...settings }
    },
    async updateCloudflareTurnSettings(value) {
      settings = {
        enabled: value.enabled,
        accountId: value.accountId,
        keyId: value.keyId,
        apiTokenConfigured: value.apiToken === undefined ? settings.apiTokenConfigured : value.apiToken.length > 0,
        analyticsTokenConfigured: value.analyticsToken === undefined ? settings.analyticsTokenConfigured : value.analyticsToken.length > 0,
      }
      return { ...settings }
    },
  }
}

const CloudflareTurnSettingsHost = defineComponent({
  name: "CloudflareTurnSettingsHost",
  props: {
    mode: {
      type: String as PropType<Mode>,
      required: true,
    },
  },
  setup(props) {
    const api = props.mode === "error"
      ? {
          ...createApi(false),
          async cloudflareTurnSettings(): Promise<Settings> {
            throw new Error("Unable to load Cloudflare TURN settings. Try again.")
          },
        }
      : createApi(props.mode === "configured")

    return () => h("div", { class: "mx-auto max-w-3xl" }, [h(CloudflareTurnSettings, { api })])
  },
})
</script>

<template>
  <Story title="Features/Settings/CloudflareTurnSettings" auto-props-disabled>
    <Variant title="Configured">
      <CloudflareTurnSettingsHost mode="configured" />
    </Variant>

    <Variant title="Disabled">
      <CloudflareTurnSettingsHost mode="disabled" />
    </Variant>

    <Variant title="Load Error">
      <CloudflareTurnSettingsHost mode="error" />
    </Variant>
  </Story>
</template>
