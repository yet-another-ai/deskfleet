<script setup lang="ts">
import { defineComponent, h, type PropType } from "vue"
import type { CentralApi, TeamTurnSettings as Settings } from "@deskfleet/client/central"
import TeamTurnSettings from "./TeamTurnSettings.vue"

const relay = ["turn:relay.example.com:3478?transport=udp", "turns:relay.example.com:5349?transport=tcp"]

function createApi(initial: Settings): Pick<CentralApi, "teamTurnSettings" | "updateTeamTurnSettings"> {
  let settings = structuredClone(initial)
  return {
    async teamTurnSettings() {
      return structuredClone(settings)
    },
    async updateTeamTurnSettings(_teamId, value) {
      settings = {
        ...settings,
        urls: [...value.urls],
        secretConfigured: value.urls.length > 0 && (settings.secretConfigured || value.secret !== undefined),
      }
      return structuredClone(settings)
    },
  }
}

const configuredSettings: Settings = { availability: "available", urls: relay, secretConfigured: true }
const emptySettings: Settings = { availability: "available", urls: [], secretConfigured: false }
const planRequiredSettings: Settings = { availability: "planRequired", urls: relay, secretConfigured: true }
const disabledBySiteSettings: Settings = { availability: "disabledBySite", urls: [], secretConfigured: false }

const TeamTurnSettingsHost = defineComponent({
  name: "TeamTurnSettingsHost",
  props: {
    initial: {
      type: Object as PropType<Settings>,
      required: true,
    },
  },
  setup(props) {
    const api = createApi(props.initial)
    return () => h("div", { class: "mx-auto max-w-3xl" }, [h(TeamTurnSettings, { teamId: "team-1", api })])
  },
})
</script>

<template>
  <Story title="Features/Team/TeamTurnSettings" auto-props-disabled>
    <Variant title="Configured">
      <TeamTurnSettingsHost :initial="configuredSettings" />
    </Variant>

    <Variant title="Empty">
      <TeamTurnSettingsHost :initial="emptySettings" />
    </Variant>

    <Variant title="Plan Required">
      <TeamTurnSettingsHost :initial="planRequiredSettings" />
    </Variant>

    <Variant title="Disabled By Site">
      <TeamTurnSettingsHost :initial="disabledBySiteSettings" />
    </Variant>
  </Story>
</template>
