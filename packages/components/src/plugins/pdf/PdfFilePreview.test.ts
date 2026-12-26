import { parseRendererWindowHash } from "@deskfleet/client/session-window"
import { getClient } from "@deskfleet/client/platform"
import type { FileResourceRequest } from "@deskfleet/client/files"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { computed } from "vue"
import { afterAll, beforeAll, expect, test, vi } from "vitest"
import AgentMarkdown from "../../components/session/AgentMarkdown.vue"
import AgentResourceViewer from "../../components/session/AgentResourceViewer.vue"
import PreviewViewer from "../../components/session/PreviewViewer.vue"
import { createUiShellContainer, uiShellInjectionKey } from "../../core/container.ts"
import { i18n } from "../../i18n/index.ts"
import { agentResourceContextKey } from "../../services/agent-resources.ts"
import PdfPreview from "./PdfPreview.vue"

vi.mock("./PdfPreview.vue", () => ({ __esModule: true, default: {
  props: ["content", "data", "mode"],
  template: "<div />",
} }))

// Production provides the shell to Vue. File reads finish outside its injection context.
const shell = createUiShellContainer()
beforeAll(() => shell.start())
afterAll(() => shell.dispose())
const request: FileResourceRequest = {
  target: { kind: "machine", teamId: "team", machineId: "machine" },
  sessionId: "session",
  uri: "./reports/summary.PDF",
}
const data = Uint8Array.of(0x25, 0x50, 0x44, 0x46, 0x00)
const name = "summary.PDF"

test("routes a scoped machine PDF to the renderer and reopens its original resource", async () => {
  const readResource = vi.fn().mockResolvedValue({ name, data, mimeType: "application/octet-stream" })
  const resolveResource = vi.fn().mockResolvedValue({ name, kind: "file", path: request.uri })
  const api = { ...getClient().files!, resolveResource, readResource }
  const global = { plugins: [createPinia(), i18n], provide: { [uiShellInjectionKey as symbol]: shell } }
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:summary")
  const open = vi.spyOn(window, "open").mockReturnValue(null)
  const view = mount(AgentResourceViewer, {
    props: { request, api, mode: "tab" }, global,
  })
  await flushPromises()
  await vi.waitFor(() => expect(view.findComponent(PdfPreview).exists()).toBe(true))
  expect(resolveResource).toHaveBeenCalledExactlyOnceWith(request)
  expect(readResource).toHaveBeenCalledExactlyOnceWith(request, { onProgress: expect.any(Function) })
  expect(view.getComponent(PdfPreview).props()).toMatchObject({ data, content: "blob:summary", mode: "tab" })
  await view.get('[data-preview-action="show-in-new-window"]').trigger("click")
  const parsed = parseRendererWindowHash(new URL(String(open.mock.calls[0]![0])).hash)
  expect(parsed).toMatchObject({ mode: "chromeless", path: "/sessions/session", teamId: "team", machineId: "machine", panelId: "preview:popout" })
  const state = JSON.parse(parsed!.panelState!) as { request: { kind: string; item: { kind: string; content: string; resourceRequest: FileResourceRequest } } }
  expect(state.request.item).toMatchObject({ kind: "pdf", content: request.uri, resourceRequest: request })
  const resourceRequest = state.request.item.resourceRequest
  view.unmount()

  const reopened = mount(PreviewViewer, {
    props: { kind: "pdf", content: request.uri, resourceRequest, api, mode: "tab" }, global,
  })
  await vi.waitFor(() => expect(reopened.findComponent(PdfPreview).exists()).toBe(true))
  expect(readResource).toHaveBeenLastCalledWith(request)
  expect(reopened.getComponent(PdfPreview).props()).toMatchObject({ data, mode: "tab" })
  reopened.unmount()
})

test("matches a Markdown embed by filename when the file API returns a generic MIME type", async () => {
  const readResource = vi.fn().mockResolvedValue({ name, data, mimeType: "application/octet-stream" })
  const view = mount(AgentMarkdown, {
    props: { text: `![Summary](${request.uri})`, api: { ...getClient().files!, readResource } },
    global: { plugins: [createPinia(), i18n], provide: {
      [uiShellInjectionKey as symbol]: shell,
      [agentResourceContextKey as symbol]: computed(() => ({ target: request.target, sessionId: request.sessionId })),
    } },
  })
  await vi.waitFor(() => expect(view.findComponent(PdfPreview).exists()).toBe(true))
  expect(readResource).toHaveBeenCalledExactlyOnceWith(request)
  expect(view.getComponent(PdfPreview).props()).toMatchObject({ data, mode: "inline" })
  view.unmount()
})
