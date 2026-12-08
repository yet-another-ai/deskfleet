import { Network } from "@lucide/vue"
import { invoke } from "injeca"
import { defineComponent, h } from "vue"
import { useI18n } from "vue-i18n"
import { i18n } from "../../i18n/index.ts"
import { portsApiKey, usePluginService, type PluginDefinition } from "../../sdk/index.ts"
import {
  defineSystemUiPlugin,
  remoteControlToolsSystemKey,
  type RemoteControlToolProps,
} from "../../sdk/system/index.ts"

export const portsUiPlugin: PluginDefinition = defineSystemUiPlugin("ports", (container, { view }) => {
  const PortForwardPanel = view.lazy(() => import("../../components/ports/PortForwardPanel.vue"), "PortForwardPanel")
  const PortsToolView = view(defineComponent((props: RemoteControlToolProps) => {
    const ports = usePluginService(portsApiKey)
    const { t } = useI18n()
    return () => {
      const { context, active } = props
      if (!context.teamId || !context.currentTarget) {
        return h("p", { class: "m-auto p-6 text-sm text-ui-text-muted" }, t("ports.unavailable"))
      }
      return h(PortForwardPanel, {
        key: `${context.teamId}:${context.machineId}`,
        api: ports,
        target: { teamId: context.teamId, machineId: context.machineId },
        machineName: context.machineName,
        online: context.online,
        active,
      })
    }
  }, { props: ["context", "active"] }))

  invoke(container, {
    dependsOn: { tools: remoteControlToolsSystemKey, ports: portsApiKey },
    callback({ tools }, { effect }) {
      effect(() => tools.registerTool({
        id: "ports",
        title: () => i18n.global.t("ports.title"),
        tooltip: ctx => `${i18n.global.t("ports.title")} — ${ctx.machineName}`,
        icon: Network,
        component: PortsToolView,
        isAvailable: ctx => !ctx.local && !ctx.mobile && ctx.platform !== "web",
      }))
    },
  })
})
