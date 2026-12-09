import { Network } from "@lucide/vue"
import { invoke } from "injeca"
import { defineComponent, h, markRaw } from "vue"
import { useI18n } from "vue-i18n"
import { i18n } from "../../i18n/index.ts"
import {
  defineSystemUiPlugin,
  portsApiKey,
  usePluginService,
  type PluginDefinition,
} from "../../sdk/index.ts"
import {
  systemWindowsKey,
  type SystemStaticWindowPanelProps,
} from "../../sdk/system/index.ts"

export const portsUiPlugin: PluginDefinition = defineSystemUiPlugin("ports", (container, { view }) => {
  const PortForwardPanel = view.lazy(() => import("./PortForwardPanel.vue"), "PortForwardPanel")
  const PortsWindowView = view(defineComponent((props: SystemStaticWindowPanelProps) => {
    const ports = usePluginService(portsApiKey)
    const { t } = useI18n()
    return () => {
      const machine = props.context.machine
      if (!machine?.teamId || !machine.currentTarget) {
        return h("p", { class: "m-auto p-6 text-sm text-ui-text-muted" }, t("ports.unavailable"))
      }
      return h(PortForwardPanel, {
        key: `${machine.teamId}:${machine.id}`,
        api: ports,
        target: { teamId: machine.teamId, machineId: machine.id },
        machineName: machine.name,
        online: machine.online,
        active: props.active,
      })
    }
  }, { props: ["context", "active"] }))

  invoke(container, {
    dependsOn: { windows: systemWindowsKey, ports: portsApiKey },
    callback({ windows }, { effect }) {
      effect(() => windows.registerStaticWindow({
        id: "ports",
        title: () => i18n.global.t("ports.title"),
        tooltip: ctx => ctx.machine ? `${i18n.global.t("ports.title")} — ${ctx.machine.name}` : i18n.global.t("ports.title"),
        icon: markRaw(Network),
        kind: "permanent",
        lazy: true,
        renderer: "always",
        scroll: true,
        component: PortsWindowView,
        when: ctx =>
          ctx.surface === "machine"
          && Boolean(ctx.machine && !ctx.machine.local)
          && !ctx.mobile
          && ctx.platform !== "web",
      }))
    },
  })
})
