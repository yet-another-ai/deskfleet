<script setup lang="ts">
import { defineComponent, h } from "vue"
import type { SiteAdministrationApi } from "@deskfleet/client/central"
import type { RecentAuthentication } from "../../composables/useRecentAuthentication.ts"
import TrialSettings from "./TrialSettings.vue"

const TrialSettingsHost = defineComponent({
  name: "TrialSettingsHost",
  props: {
    trialDays: {
      type: Number,
      required: true,
    },
  },
  setup(props) {
    const api: Pick<SiteAdministrationApi, "trialSettings" | "updateTrialSettings"> = {
      trialSettings: async () => ({ trialDays: props.trialDays }),
      updateTrialSettings: async settings => settings,
    }
    const confirmed: RecentAuthentication["confirmed"] = async action => action()
    return () => h("div", { class: "mx-auto max-w-3xl" }, [h(TrialSettings, { api, confirmed })])
  },
})
</script>

<template>
  <Story title="Settings/TrialSettings" auto-props-disabled>
    <Variant title="Default">
      <TrialSettingsHost :trial-days="7" />
    </Variant>

    <Variant title="Disabled">
      <TrialSettingsHost :trial-days="0" />
    </Variant>
  </Story>
</template>
