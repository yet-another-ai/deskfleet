import { createClientContainer } from "@deskfleet/client/core/container"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { defineSystemClientPlugin } from "@deskfleet/client/sdk/system/index"
import { defineKey, graph, invoke, peek, provide, stop } from "injeca"
import { defineComponent } from "vue"
import { expect, test, vi } from "vitest"
import { locateCommentOrigin, pendingCommentLocate } from "../composables/useInlineComments.ts"
import { commentsSdkKey, defineSystemUiPlugin, defineUiPlugin, windowsSdkKey } from "../sdk/index.ts"
import { systemWindowsKey } from "../sdk/system/index.ts"
import { workspacePromptAttachments, type ComposerAttachment } from "../services/composer-attachments.ts"
import {
  configureDefaultUiShell,
  createUiShellContainer,
  getActiveUiShell,
  pushScopedUiShell,
  useUiShell,
} from "./container.ts"
import { uiShellStateCoreKey } from "./keys.ts"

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
  expect(peek(uiShell.pluginContainers[1]!, commentsSdkKey).kind).toBe("resolved")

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

test("user-level plugins register comment origins for locate and ACP normalization via commentsSdkKey", async () => {
  const locateSpy = vi.fn(() => true)
  const webPreviewCommentPlugin = defineUiPlugin("web-preview", container => {
    invoke(container, {
      dependsOn: { comments: commentsSdkKey },
      callback({ comments }, { effect }) {
        effect(() => comments.registerOrigin({
          id: "web-preview",
          locate: locateSpy,
          normalizeToLlmContent: ctx => [{
            type: "resource",
            resource: { uri: ctx.uri, mimeType: "application/vnd.deskfleet.web-comment+json", text: ctx.text },
          }],
        }))
      },
    })
  })

  const clientHandle = createClientContainer({ api: stubApi, plugins: [] })
  await clientHandle.start()
  const uiShell = createUiShellContainer({ parent: clientHandle.container, plugins: [webPreviewCommentPlugin] })
  await uiShell.start()
  const popScoped = pushScopedUiShell(uiShell)

  try {
    const attachment: ComposerAttachment = {
      id: "att-web-1",
      kind: "pasted_text",
      label: "localhost:5173 · 10%, 20% (30%×40%)",
      uri: "deskfleet://comment/region/web-1",
      text: "@@ http://localhost:5173/ @@",
      lines: 1,
      comment: {
        kind: "region",
        targetKey: "web-preview:http://localhost:5173/",
        origin: { kind: "plugin", originId: "web-preview", params: { url: "http://localhost:5173/" } },
        x: 0.1, y: 0.2, width: 0.3, height: 0.4,
      },
    }

    expect(workspacePromptAttachments([attachment])).toEqual([{
      type: "resource",
      resource: { uri: "deskfleet://comment/region/web-1", mimeType: "application/vnd.deskfleet.web-comment+json", text: "@@ http://localhost:5173/ @@" },
    }])

    expect(locateCommentOrigin("sess-1", attachment)).toBe(true)
    expect(locateSpy).toHaveBeenCalledWith({
      sessionId: "sess-1",
      attachmentId: "att-web-1",
      comment: attachment.comment,
      params: { url: "http://localhost:5173/" },
    })
    expect(pendingCommentLocate.value?.id).toBe("att-web-1")

    await stop(uiShell.pluginContainers[0]!)
    expect(workspacePromptAttachments([attachment])[0]).toMatchObject({ type: "resource", resource: { mimeType: "text/plain" } })
  } finally {
    pendingCommentLocate.value = null
    popScoped()
    await uiShell.dispose()
    await clientHandle.dispose()
  }
})

test("useUiShell throws when no UI shell container is configured or provided", () => {
  const previousDefault = getActiveUiShell()
  configureDefaultUiShell(undefined)
  try {
    expect(() => useUiShell()).toThrow("The DeskFleet UI shell container has not been configured")
  } finally {
    configureDefaultUiShell(previousDefault)
  }
})
