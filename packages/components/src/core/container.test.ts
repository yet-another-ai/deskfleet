import { createClientContainer } from "@deskfleet/client/core/container"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { defineSystemClientPlugin } from "@deskfleet/client/sdk/system/index"
import { defineKey, graph, invoke, peek, provide } from "injeca"
import { defineComponent } from "vue"
import { expect, test, vi } from "vitest"
import { createUiShellContainer } from "./container.ts"
import { uiShellStateCoreKey } from "./keys.ts"
import { defineUiPlugin } from "../sdk/index.ts"
import { defineSystemUiPlugin, remoteControlToolsSystemKey } from "../sdk/system/index.ts"

const stubApi = {
  platform: "linux",
  locale: "en-US",
} as unknown as DeskfleetDesktopApi

const StubIcon = defineComponent({ template: "<span />" })
const StubPanel = defineComponent({ template: "<div />" })

test("UI shell inherits client SDK keys while isolating UI system SDK from user-level plugins", async () => {
  const portsKey = defineKey<{ active: boolean }>("deskfleet:test:ports-api", { exclusive: true })
  const previewKey = defineKey<{ registerKind: (id: string) => void }>("deskfleet:test:preview-sdk", {
    exclusive: true,
  })
  const registeredKinds: string[] = []
  const leaked = vi.fn()

  const clientPortsPlugin = defineSystemClientPlugin("ports", container => {
    provide(container, portsKey, {
      visibility: "parent",
      build: () => ({ active: true }),
    })
  })

  const clientHandle = createClientContainer({
    api: stubApi,
    plugins: [clientPortsPlugin],
  })
  await clientHandle.start()

  const uiPortsSystemPlugin = defineSystemUiPlugin("ports", container => {
    invoke(container, {
      dependsOn: { tools: remoteControlToolsSystemKey, ports: portsKey },
      callback({ tools }, { effect }) {
        effect(() => tools.registerTool({
          id: "ports",
          title: "Port forwarding",
          icon: StubIcon,
          component: StubPanel,
          isAvailable: ctx => !ctx.local && !ctx.mobile && ctx.platform !== "web",
        }))
      },
    })
  })

  const uiPreviewSystemPlugin = defineSystemUiPlugin("preview", container => {
    provide(container, previewKey, {
      visibility: "parent",
      build: () => ({
        registerKind(id: string) {
          registeredKinds.push(id)
        },
      }),
    })
  })

  const webPreviewUserPlugin = defineUiPlugin("web-preview", container => {
    invoke(container, {
      dependsOn: { preview: previewKey, ports: portsKey },
      callback({ preview }) {
        preview.registerKind("web-preview")
      },
    })
  })

  const userSystemLeakAttempt = defineUiPlugin("attempt-system", container => {
    invoke(container, {
      dependsOn: { tools: remoteControlToolsSystemKey },
      callback() {
        leaked()
      },
    })
  })

  const uiShell = createUiShellContainer({
    parent: clientHandle.container,
    plugins: [uiPortsSystemPlugin, uiPreviewSystemPlugin, webPreviewUserPlugin, userSystemLeakAttempt],
  })
  await uiShell.start()

  expect(uiShell.state.remoteControlTools.value.map(tool => tool.id)).toEqual(["ports"])
  expect(registeredKinds).toEqual(["web-preview"])
  expect(leaked).not.toHaveBeenCalled()
  expect(peek(uiShell.pluginContainers[2]!, uiShellStateCoreKey).kind).toBe("missing")
  expect(peek(uiShell.pluginContainers[2]!, remoteControlToolsSystemKey).kind).toBe("missing")

  const blockedExplanation = graph(uiShell.container).units().find(
    unit => unit.owner.kind === "plugin" && unit.owner.pluginId === "attempt-system",
  )
  expect(blockedExplanation?.phase).toBe("pending")

  await uiShell.stop()
  expect(uiShell.state.remoteControlTools.value).toEqual([])

  await uiShell.dispose()
  await clientHandle.dispose()
})
