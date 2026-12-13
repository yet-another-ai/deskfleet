import { CLIENT_CORE_PRIVATE_KEYS } from "@deskfleet/client/core/keys"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { getClient } from "@deskfleet/client/platform"
import { CLIENT_SYSTEM_SDK_KEYS } from "@deskfleet/client/sdk/system/index"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { DockviewVue, type DockviewReadyEvent } from "dockview-vue"
import { invoke, peek, stop } from "injeca"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { defineComponent, h } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import AgentMarkdown from "../../components/session/AgentMarkdown.vue"
import PreviewViewer from "../../components/session/PreviewViewer.vue"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { UI_CORE_PRIVATE_KEYS } from "../../core/keys.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import {
  commentsSdkKey,
  defineUiPlugin,
  previewSdkKey,
  type PluginDefinition,
} from "../../sdk/index.ts"
import { UI_SYSTEM_SDK_KEYS } from "../../sdk/system/index.ts"
import {
  buildPromptContent,
  workspacePromptAttachments,
  type ComposerAttachment,
} from "../../services/composer-attachments.ts"
import {
  isPannablePreview,
  previewDefaultTitle,
  resolveMarkdownCodePreview,
  resolvePreviewCommentKind,
  resolvePreviewFormat,
} from "../../services/preview.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import RemoteControlView from "../../views/RemoteControlView.vue"
import { instantiateMermaidSvg } from "./mermaid-svg.ts"
import * as mermaidService from "./mermaid.ts"
import { previewUiPlugin } from "../preview/plugin.ts"
import { mermaidUiPlugin } from "./plugin.ts"

let activeShell: TestUiShellContext | undefined
const mountedWrappers: VueWrapper[] = []
const mountedHosts: HTMLElement[] = []
const activePinias: Array<ReturnType<typeof createPinia>> = []

afterEach(async () => {
  for (const wrapper of mountedWrappers.splice(0)) wrapper.unmount()
  for (const host of mountedHosts.splice(0)) host.remove()
  setActivePinia(undefined)
  for (const pinia of activePinias.splice(0)) disposePinia(pinia)
  await activeShell?.dispose()
  activeShell = undefined
  vi.restoreAllMocks()
  vi.useRealTimers()
  await router.replace("/")
})

test("isolates core-private and system SDK keys from user-level mermaidUiPlugin", async () => {
  expect(mermaidUiPlugin.builtin).toBe(false)

  const api: DeskfleetDesktopApi = { ...getClient(), platform: "linux", mobile: false }
  activeShell = await createTestUiShell({
    api,
    uiPlugins: [previewUiPlugin, mermaidUiPlugin],
  })

  const mermaidContainer = activeShell.uiShell.pluginContainers[1]!
  for (const key of [
    ...CLIENT_CORE_PRIVATE_KEYS,
    ...CLIENT_SYSTEM_SDK_KEYS,
    ...UI_CORE_PRIVATE_KEYS,
    ...UI_SYSTEM_SDK_KEYS,
  ]) {
    expect(peek(mermaidContainer, key).kind).toBe("missing")
  }
  expect(peek(mermaidContainer, previewSdkKey).kind).toBe("resolved")
  expect(peek(mermaidContainer, commentsSdkKey).kind).toBe("resolved")
})

test("registers and tears down Mermaid viewer, format, inline Markdown, region comments, and ACP content normalization", async () => {
  vi.spyOn(mermaidService, "renderMermaidDiagram").mockResolvedValue(
    instantiateMermaidSvg(
      `<svg xmlns="http://www.w3.org/2000/svg" id="root" viewBox="0 0 300 120"><g class="node" id="flowchart-A-0"><text>Client</text></g><g class="node" id="flowchart-B-1"><text>Daemon</text></g></svg>`,
      "deskfleet-mermaid-source-1",
    ),
  )
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    (() => ({ drawImage: vi.fn() })) as unknown as typeof HTMLCanvasElement.prototype.getContext,
  )
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==")

  const api: DeskfleetDesktopApi = { ...getClient(), platform: "linux", mobile: false }
  activeShell = await createTestUiShell({
    api,
    uiPlugins: [previewUiPlugin, mermaidUiPlugin],
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  activePinias.push(pinia)

  // Format recognition and plugin-owned default title
  const mmdFormat = resolvePreviewFormat("architecture.mmd")
  expect(mmdFormat?.views).toEqual(["mermaid", "source"])
  expect(resolvePreviewFormat("flow.mermaid")?.id).toBe("mermaid")
  expect(isPannablePreview("mermaid")).toBe(true)
  expect(previewDefaultTitle("mermaid", key => key)).toBe(i18n.global.t("mermaid.title"))
  expect(resolvePreviewCommentKind(mmdFormat, "mermaid", "tab")).toBe("region")

  // Inline Markdown fenced block -> PreviewViewer -> MermaidPreview viewer
  expect(resolveMarkdownCodePreview("mermaid")?.id).toBe("mermaid")
  const mdWrapper = mount(AgentMarkdown, {
    props: { text: "```mermaid\nflowchart LR\n  A --> B\n```" },
    global: { plugins: [pinia, router, i18n], provide: activeShell.provide },
  })
  await flushPromises()
  expect(mdWrapper.find('[data-preview="mermaid-0"] [data-mermaid-content] svg').exists()).toBe(true)
  mdWrapper.unmount()

  // Region comment selection -> normalizeToLlmContent -> ACP resource + raster PNG image
  vi.useFakeTimers()
  const host = document.createElement("div")
  document.body.appendChild(host)
  mountedHosts.push(host)
  const viewer = mount(PreviewViewer, {
    attachTo: host,
    props: {
      kind: "mermaid",
      text: "flowchart LR\n  A --> B",
      filename: "flow.mmd",
      mode: "tab",
      source: { sessionId: "sess-mmd", itemId: "flow.mmd" },
    },
    global: { plugins: [pinia, router, i18n], provide: activeShell.provide },
  })
  mountedWrappers.push(viewer)
  await flushPromises()

  const mockRect = (el: Element, left: number, top: number, width: number, height: number) =>
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
      x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON: () => ({}),
    } as DOMRect)
  mockRect(viewer.get("[data-mermaid-canvas]").element, 0, 0, 300, 120)
  mockRect(viewer.get("[data-mermaid-stage]").element, 0, 0, 300, 120)
  mockRect(viewer.get("[data-mermaid-content] > svg").element, 0, 0, 300, 120)
  const nodes = viewer.findAll("[data-mermaid-content] .node")
  mockRect(nodes[0]!.element, 10, 10, 90, 40)
  mockRect(nodes[1]!.element, 180, 60, 90, 40)

  await viewer.get('[data-preview-action="comment-mode"]').trigger("click")
  const canvasEl = viewer.get("[data-mermaid-canvas]").element
  canvasEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 5, clientY: 5 }))
  document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, button: 0, clientX: 110, clientY: 55 }))
  await vi.advanceTimersByTimeAsync(20)
  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 110, clientY: 55 }))
  await flushPromises()
  vi.useRealTimers()

  const store = useAgentSessionsStore(pinia)
  const commentAttachment = store.draftAttachments["sess-mmd"]![0] as Extract<ComposerAttachment, { kind: "pasted_text" }>
  expect(commentAttachment.comment).toMatchObject({ kind: "region", previewId: "mermaid" })
  expect(commentAttachment.text).toContain('node A: "Client"')

  // Simulate rasterized PNG crop finishing and check ACP modality normalization
  commentAttachment.previewImage = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" }
  const normalized = workspacePromptAttachments([commentAttachment])
  expect(normalized).toEqual([
    {
      type: "resource",
      resource: {
        uri: commentAttachment.uri!,
        mimeType: "text/plain",
        text: expect.stringContaining('node A: "Client"'),
      },
    },
    {
      type: "image",
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUg==",
    },
  ])
  expect(await buildPromptContent({ draft: "Inspect node A", attachments: [commentAttachment], sessionId: "sess-mmd" })).toHaveLength(3)

  viewer.unmount()
  host.remove()

  // Stopping mermaidUiPlugin unregisters format, inline Markdown syntax, and comment normalization cleanly
  const mermaidContainer = activeShell.uiShell.pluginContainers[1]!
  await stop(mermaidContainer)
  expect(resolvePreviewFormat("architecture.mmd")).toBeUndefined()
  expect(resolveMarkdownCodePreview("mermaid")).toBeUndefined()
  expect(isPannablePreview("mermaid")).toBe(false)

  const fallbackMd = mount(AgentMarkdown, {
    props: { text: "```mermaid\nflowchart LR\n  A --> B\n```" },
    global: { plugins: [pinia, router, i18n], provide: activeShell.provide },
  })
  await flushPromises()
  expect(fallbackMd.find('[data-preview="mermaid-0"]').exists()).toBe(false)
  expect(fallbackMd.get("[data-code-block] pre code").text()).toContain("flowchart LR")
  fallbackMd.unmount()
})

test("custom user-level Preview plugin customizes inline Markdown and LLM comment modality blocks", async () => {
  const customChartPlugin: PluginDefinition = defineUiPlugin("chartspec", (container, { view }) => {
    const ChartViewer = view(defineComponent({
      props: { text: { type: String, default: "" } },
      setup(props) {
        return () => h("div", { "data-custom-chart": props.text })
      },
    }))
    invoke(container, {
      dependsOn: { preview: previewSdkKey },
      callback({ preview }, { effect }) {
        effect(() => preview.registerPreview({
          id: "chartspec",
          viewer: ChartViewer,
          format: {
            defaultTitle: "Chart Spec",
            payload: "text",
            extensions: ["chartspec"],
            includeSourceView: true,
          },
          markdown: { codeLanguages: ["chartspec"] },
          comments: {
            selection: "region",
            normalizeToLlmContent: ctx => [
              {
                type: "resource",
                resource: {
                  uri: ctx.uri,
                  mimeType: "application/vnd.deskfleet.chartspec+json",
                  text: JSON.stringify({ note: ctx.text, region: ctx.comment }),
                },
              },
            ],
          },
        }))
      },
    })
  })

  const api: DeskfleetDesktopApi = { ...getClient(), platform: "linux", mobile: false }
  activeShell = await createTestUiShell({
    api,
    uiPlugins: [previewUiPlugin, customChartPlugin],
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  activePinias.push(pinia)

  const md = mount(AgentMarkdown, {
    props: { text: "```chartspec\nseries: cpu\n```" },
    global: { plugins: [pinia, router, i18n], provide: activeShell.provide },
  })
  mountedWrappers.push(md)
  await flushPromises()
  expect(md.get('[data-preview="chartspec-0"] [data-custom-chart]').attributes("data-custom-chart")).toBe("series: cpu")

  const attachment: ComposerAttachment = {
    id: "att-1",
    kind: "pasted_text",
    text: "Spike at t=40s",
    lines: 1,
    uri: "deskfleet://comment/chartspec/1",
    comment: { kind: "region", previewId: "chartspec", targetKey: "preview:cpu.chartspec:chartspec", x: 0.2, y: 0.1, width: 0.3, height: 0.4 },
  }
  expect(workspacePromptAttachments([attachment])).toEqual([
    {
      type: "resource",
      resource: {
        uri: "deskfleet://comment/chartspec/1",
        mimeType: "application/vnd.deskfleet.chartspec+json",
        text: expect.stringContaining('"Spike at t=40s"'),
      },
    },
  ])
})

test("opens preview tabs directly inside RemoteControlView (machine surface) beside machine terminals", async () => {
  vi.spyOn(mermaidService, "renderMermaidDiagram").mockResolvedValue('<svg data-test-mermaid="ok"><g></g></svg>')

  const api: DeskfleetDesktopApi = { ...getClient(), platform: "linux", mobile: false }
  activeShell = await createTestUiShell({
    api,
    uiPlugins: [previewUiPlugin, mermaidUiPlugin],
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  activePinias.push(pinia)

  const fleet = useFleetStore(pinia)
  fleet.localDesktopTarget.online = true
  const terminals = useTerminalsStore(pinia)
  terminals.loaded = true
  terminals.sessions = [{ id: "term-1", title: "zsh", cwd: "/work", cols: 80, rows: 24, status: "running" }]
  await router.replace(`/machines/${fleet.targetId}/control`)

  const host = document.createElement("div")
  document.body.appendChild(host)
  mountedHosts.push(host)
  const wrapper = mount(RemoteControlView, {
    attachTo: host,
    props: { machineId: fleet.targetId },
    global: {
      plugins: [pinia, router, i18n],
      provide: { [platformClientKey as symbol]: api, ...activeShell.provide },
      stubs: {
        WindowToolbar: true,
        TerminalSurface: true,
        FileTransferPanel: true,
      },
    },
  })
  mountedWrappers.push(wrapper)
  await flushPromises()

  const { api: dockApi } = wrapper.getComponent(DockviewVue).emitted("ready")![0]![0] as DockviewReadyEvent
  const layout = useLayoutStore(pinia)
  expect(
    layout.requestSessionWindow({
      kind: "preview",
      item: { kind: "mermaid", text: "graph TD\n  Term --> Preview", title: "pipeline.mmd" },
    }),
  ).toBe(true)
  await flushPromises()

  const previewPanel = dockApi.panels.find(panel => panel.id.startsWith("preview:"))
  expect(previewPanel).toBeTruthy()
  expect(previewPanel?.api.title).toBe("pipeline.mmd")
  await expect.poll(() => wrapper.find('svg[data-test-mermaid="ok"]').exists()).toBe(true)

  wrapper.unmount()
  host.remove()
})
