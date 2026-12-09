import { createClientContainer } from "@deskfleet/client/core/container"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { defineSystemClientPlugin } from "@deskfleet/client/sdk/system/index"
import { defineKey, graph, invoke, peek, provide } from "injeca"
import { defineComponent } from "vue"
import { expect, test, vi } from "vitest"
import { createUiShellContainer } from "./container.ts"
import { uiShellStateCoreKey } from "./keys.ts"
import { defineSystemUiPlugin, defineUiPlugin, windowsSdkKey } from "../sdk/index.ts"
import { systemWindowsKey } from "../sdk/system/index.ts"

const stubApi = {
  platform: "linux",
  locale: "en-US",
} as unknown as DeskfleetDesktopApi

const StubIcon = defineComponent({ template: "<span />" })
const StubPanel = defineComponent({ template: "<div />" })

test("UI shell inherits client SDK keys, provides universal windowsSdkKey, and isolates systemWindowsKey from user plugins", async () => {
  const portsKey = defineKey<{ active: boolean }>("deskfleet:test:ports-api", { exclusive: true })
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
      dependsOn: { windows: systemWindowsKey, ports: portsKey },
      callback({ windows }, { effect }) {
        effect(() => windows.registerStaticWindow({
          id: "ports",
          title: "Port forwarding",
          icon: StubIcon,
          component: StubPanel,
          when: ctx => ctx.surface === "machine" && Boolean(ctx.machine && !ctx.machine.local),
        }))
      },
    })
  })

  const webPreviewUserPlugin = defineUiPlugin("web-preview", container => {
    invoke(container, {
      dependsOn: { windows: windowsSdkKey, ports: portsKey },
      callback({ windows }, { effect }) {
        effect(() => windows.registerWindow({
          id: "web-preview",
          defaultTitle: "Web preview",
          component: StubPanel,
          when: ctx => Boolean(ctx.machine),
        }))
      },
    })
  })

  const userSystemLeakAttempt = defineUiPlugin("attempt-system", container => {
    invoke(container, {
      dependsOn: { windows: systemWindowsKey },
      callback() {
        leaked()
      },
    })
  })

  const uiShell = createUiShellContainer({
    parent: clientHandle.container,
    plugins: [uiPortsSystemPlugin, webPreviewUserPlugin, userSystemLeakAttempt],
  })
  await uiShell.start()

  expect(uiShell.state.systemStaticWindows.value.map(win => win.id)).toEqual(["ports"])
  expect(uiShell.state.customWindows.value.map(win => win.id)).toEqual(["web-preview"])
  expect(leaked).not.toHaveBeenCalled()
  expect(peek(uiShell.pluginContainers[1]!, uiShellStateCoreKey).kind).toBe("missing")
  expect(peek(uiShell.pluginContainers[1]!, systemWindowsKey).kind).toBe("missing")
  expect(peek(uiShell.pluginContainers[1]!, windowsSdkKey).kind).toBe("resolved")

  const blockedExplanation = graph(uiShell.container).units().find(
    unit => unit.owner.kind === "plugin" && unit.owner.pluginId === "attempt-system",
  )
  expect(blockedExplanation?.phase).toBe("pending")

  await uiShell.stop()
  expect(uiShell.state.systemStaticWindows.value).toEqual([])
  expect(uiShell.state.customWindows.value).toEqual([])

  await uiShell.dispose()
  await clientHandle.dispose()
})
