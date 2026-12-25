<script setup lang="ts">
import { defineComponent, h, type PropType } from "vue"
import type { SiteAdministrationApi, TurnSettings as Settings } from "@deskfleet/client/central"
import TurnSettings from "./TurnSettings.vue"

type Mode = "configured" | "empty" | "teamDisabled" | "error"

function createApi(initial: string[], allowTeamServers = true): Pick<SiteAdministrationApi, "turnSettings" | "updateTurnSettings"> {
  let settings: Settings = { urls: [...initial], allowTeamServers }
  return {
    async turnSettings() {
      return { ...settings, urls: [...settings.urls] }
    },
    async updateTurnSettings(value) {
      settings = { ...value, urls: [...value.urls] }
      return { ...settings, urls: [...settings.urls] }
    },
  }
}

const TurnSettingsHost = defineComponent({
  name: "TurnSettingsHost",
  props: {
    mode: {
      type: String as PropType<Mode>,
      required: true,
    },
  },
  setup(props) {
    let api: Pick<SiteAdministrationApi, "turnSettings" | "updateTurnSettings">
    switch (props.mode) {
      case "configured":
        api = createApi(["turn:primary.example.com:3478?transport=udp", "turns:backup.example.com:5349?transport=tcp"])
        break
      case "empty":
        api = createApi([])
        break
      case "teamDisabled":
        api = createApi(["turn:primary.example.com:3478?transport=udp"], false)
        break
      case "error":
        api = {
          ...createApi([]),
          async turnSettings(): Promise<Settings> {
            throw new Error("Unable to load TURN servers. Try again.")
          },
        }
        break
    }
    return () => h("div", { class: "mx-auto max-w-3xl" }, [h(TurnSettings, { api })])
  },
})
</script>

<template>
  <Story title="Features/Settings/TurnSettings" auto-props-disabled>
    <Variant title="Configured">
      <TurnSettingsHost mode="configured" />
    </Variant>

    <Variant title="Empty">
      <TurnSettingsHost mode="empty" />
    </Variant>

    <Variant title="Team Servers Disabled">
      <TurnSettingsHost mode="teamDisabled" />
    </Variant>

    <Variant title="Load Error">
      <TurnSettingsHost mode="error" />
    </Variant>
  </Story>
</template>
