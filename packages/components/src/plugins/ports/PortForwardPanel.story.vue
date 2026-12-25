<script setup lang="ts">
import { createClientContainer } from "@deskfleet/client/core/container"
import { getClient } from "@deskfleet/client/platform"
import { createStaticPortsClientPlugin } from "@deskfleet/client/plugins/index"
import type { PortForward, PortForwardTarget, PortsApi } from "@deskfleet/client/ports"
import { computed, defineComponent, h, onMounted, onScopeDispose, provide, ref } from "vue"
import { useRouter } from "vue-router"
import { accountSessionKey, useAccountSession } from "../../composables/useAccountSession.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { createUiShellContainer, uiShellInjectionKey } from "../../core/container.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import RemoteControlView from "../../views/RemoteControlView.vue"
import PortForwardPanel from "./PortForwardPanel.vue"

function portFixture(target: PortForwardTarget, populated: boolean): PortsApi {
  let forwards: PortForward[] = populated ? [
    { id: "preview", target, localHost: "127.0.0.1", localPort: 3000, targetHost: "127.0.0.1", targetPort: 3000 },
    { id: "database", target, localHost: "127.0.0.1", localPort: 15432, targetHost: "::1", targetPort: 5432 },
  ] : []
  let nextId = 1
  return {
    async list() { return structuredClone(forwards) },
    async start(request) {
      const localPort = request.localPort || 45000 + nextId
      if (forwards.some(forward => forward.localPort === localPort)) throw new Error("This local port is already in use.")
      const forward: PortForward = {
        id: `forward-${nextId++}`,
        target: { ...request.target },
        localHost: "127.0.0.1",
        localPort,
        targetHost: request.targetHost ?? "127.0.0.1",
        targetPort: request.targetPort,
      }
      forwards.push(forward)
      return structuredClone(forward)
    },
    async stop(id) { forwards = forwards.filter(forward => forward.id !== id) },
  }
}

const PortForwardHarness = defineComponent({
  name: "PortForwardHarness",
  props: {
    populated: {
      type: Boolean,
      default: false,
    },
    online: {
      type: Boolean,
      default: true,
    },
    narrow: {
      type: Boolean,
      default: false,
    },
  },
  setup(props) {
    const target: PortForwardTarget = { teamId: "example-team", machineId: "build-machine" }
    const api = portFixture(target, props.populated)
    return () => h(
      "div",
      {
        class: "mx-auto min-w-0",
        style: { width: props.narrow ? "min(100%, 360px)" : "min(100%, 1000px)" },
      },
      [
        h(PortForwardPanel, {
          api,
          target,
          machineName: "Build machine",
          online: props.online,
          active: true,
        }),
      ],
    )
  },
})

const RemoteControlPortsHarness = defineComponent({
  name: "RemoteControlPortsHarness",
  props: {
    populated: {
      type: Boolean,
      default: false,
    },
  },
  setup(props) {
    const host = getClient()
    const fleet = useFleetStore()
    const account = useAccountSession()!
    const router = useRouter()
    const ready = ref(false)
    const hostTarget = host.target!
    const previousLocal = hostTarget.local
    const previousDesktop = fleet.localDesktopTarget
    const previousPath = router.currentRoute.value.fullPath
    const machine = account.machines.value.find(value => value.id === fleet.targetId)!
    const target = { teamId: machine.teamId, machineId: machine.id }
    // The shared fixture's Fleet store captured this target before injection.
    hostTarget.local = false
    fleet.localDesktopTarget = { ...previousDesktop, name: "Build machine", online: true, desktop: true }
    const storyApi = { ...host, platform: "darwin" as const, mobile: false, target: { id: target.machineId, local: false } }
    const storyClient = createClientContainer({
      api: storyApi,
      plugins: [createStaticPortsClientPlugin(portFixture(target, props.populated))],
    })
    const storyUiShell = createUiShellContainer({ parent: storyClient.container })
    provide(platformClientKey, storyApi)
    provide(uiShellInjectionKey, storyUiShell)
    provide(accountSessionKey, {
      ...account,
      machines: computed(() => [{ ...machine, name: "Build machine", online: true }]),
      localMachineId: computed(() => undefined),
    })
    onMounted(async () => {
      await storyClient.start()
      await storyUiShell.start()
      await router.replace({ name: "machine-control", params: { machineId: target.machineId }, query: { tab: "ports" } })
      ready.value = true
    })
    onScopeDispose(() => {
      hostTarget.local = previousLocal
      fleet.localDesktopTarget = previousDesktop
      void storyUiShell.dispose()
      void storyClient.dispose()
      void router.replace(previousPath)
    })
    return () => h(
      "main",
      { class: "flex h-[720px] min-h-0 flex-col overflow-hidden rounded-xl border border-ui-border bg-ui-canvas" },
      ready.value ? [h(RemoteControlView, { machineId: target.machineId })] : [],
    )
  },
})
</script>

<template>
  <Story title="Features/Remote control/Port forwarding" auto-props-disabled>
    <Variant title="Empty">
      <PortForwardHarness :populated="false" :online="true" :narrow="false" />
    </Variant>

    <Variant title="Active">
      <PortForwardHarness :populated="true" :online="true" :narrow="false" />
    </Variant>

    <Variant title="Offline">
      <PortForwardHarness :populated="true" :online="false" :narrow="false" />
    </Variant>

    <Variant title="Narrow">
      <PortForwardHarness :populated="false" :online="true" :narrow="true" />
    </Variant>

    <Variant title="Remote Control Tab">
      <RemoteControlPortsHarness :populated="false" />
    </Variant>
  </Story>
</template>
