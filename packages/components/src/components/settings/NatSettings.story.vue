<script setup lang="ts">
import type { Vue3StorySetupApi } from "@histoire/plugin-vue"
import type { NatTestResult, NetworkDiagnosticsApi } from "@deskfleet/client/network-diagnostics"
import { getClient } from "@deskfleet/client/platform"
import { defineComponent, h, nextTick, provide, type PropType } from "vue"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import NatSettings from "./NatSettings.vue"

const fullCone: NatTestResult = {
  server: "192.0.2.10:3478",
  localAddress: "192.168.1.5:50000",
  publicAddress: "203.0.113.5:60000",
  mapping: "endpoint-independent",
  filtering: "endpoint-independent",
  status: "complete",
  durationMs: 1200,
}

type NatScenario = "fullCone" | "symmetric" | "testing" | "unsupported" | "failed" | "noStunServer" | "browser"

function createApi(scenario: NatScenario): NetworkDiagnosticsApi | undefined {
  switch (scenario) {
    case "fullCone":
      return { testNat: async () => fullCone }
    case "symmetric":
      return {
        testNat: async () => ({
          ...fullCone,
          mapping: "address-and-port-dependent",
          filtering: "address-and-port-dependent",
        }),
      }
    case "testing":
      return { testNat: () => new Promise(() => {}) }
    case "unsupported":
      return {
        testNat: async () => ({
          ...fullCone,
          mapping: "unknown",
          filtering: "unknown",
          status: "server-unsupported",
        }),
      }
    case "failed":
      return {
        testNat: async () => {
          throw new Error("STUN hostname could not be resolved")
        },
      }
    case "noStunServer":
      return {
        testNat: async () => {
          throw new Error(i18n.global.t("developerSettings.noStunServer"))
        },
      }
    case "browser":
      return undefined
  }
}

const NatSettingsHost = defineComponent({
  name: "NatSettingsHost",
  props: {
    scenario: {
      type: String as PropType<NatScenario>,
      required: true,
    },
  },
  setup(props) {
    provide(platformClientKey, { ...getClient(), networkDiagnostics: createApi(props.scenario) })
    return () => h("div", { class: "mx-auto max-w-3xl" }, [h(NatSettings)])
  },
})

function runTest({ hooks }: Vue3StorySetupApi) {
  hooks.onMounted(async () => {
    document.querySelector<HTMLButtonElement>("button")?.click()
    await nextTick()
  })
}
</script>

<template>
  <Story title="Features/Settings/NatSettings" auto-props-disabled>
    <Variant title="Default">
      <NatSettingsHost scenario="fullCone" />
    </Variant>

    <Variant title="Full Cone" :setup-app="runTest">
      <NatSettingsHost scenario="fullCone" />
    </Variant>

    <Variant title="Symmetric" :setup-app="runTest">
      <NatSettingsHost scenario="symmetric" />
    </Variant>

    <Variant title="Testing" :setup-app="runTest">
      <NatSettingsHost scenario="testing" />
    </Variant>

    <Variant title="Unsupported Server" :setup-app="runTest">
      <NatSettingsHost scenario="unsupported" />
    </Variant>

    <Variant title="Failed" :setup-app="runTest">
      <NatSettingsHost scenario="failed" />
    </Variant>

    <Variant title="No Stun Server" :setup-app="runTest">
      <NatSettingsHost scenario="noStunServer" />
    </Variant>

    <Variant title="Browser">
      <NatSettingsHost scenario="browser" />
    </Variant>
  </Story>
</template>
