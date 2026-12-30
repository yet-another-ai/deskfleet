import type { FileResourceRequest, FilesApi } from "@deskfleet/client/files"
import { getClient } from "@deskfleet/client/platform"
import { parseRendererWindowHash } from "@deskfleet/client/session-window"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import PreviewViewer from "./PreviewViewer.vue"

afterEach(async () => {
  await router.replace("/")
  window.location.hash = ""
  vi.restoreAllMocks()
})

test("preserves local resourceRequest (without window-scoped grantId) when popping out a local file preview", async () => {
  const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
  const localRequest: FileResourceRequest = {
    target: { kind: "local", grantId: "window-1-grant" },
    sessionId: "local-session-1",
    uri: "./images/diagram.png",
    basePath: "/work/docs/README.md",
  }
  const readResource = vi.fn().mockResolvedValue({
    name: "diagram.png",
    data: bytes,
    mimeType: "image/png",
    canOpen: true,
  })
  const api = { ...getClient().files!, readResource } as unknown as FilesApi
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:diagram")
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null)

  const pinia = createPinia()
  const view = mount(PreviewViewer, {
    attachTo: document.body,
    props: {
      kind: "image",
      content: localRequest.uri,
      resourceRequest: localRequest,
      api,
      mode: "tab",
    },
    global: { plugins: [pinia, router, i18n] },
  })
  await flushPromises()
  expect(readResource).toHaveBeenCalledExactlyOnceWith(localRequest)

  await view.get('[data-preview-action="show-in-new-window"]').trigger("click")
  await flushPromises()
  expect(openSpy).toHaveBeenCalledOnce()

  const parsed = parseRendererWindowHash(new URL(String(openSpy.mock.calls[0]![0])).hash)
  expect(parsed).toMatchObject({
    mode: "chromeless",
    path: "/sessions/local-session-1",
    panelId: "preview:popout",
  })
  const state = JSON.parse(parsed!.panelState!) as {
    request: {
      kind: string
      item: {
        kind: string
        content?: string
        resourceRequest?: FileResourceRequest
      }
    }
  }
  expect(state.request.item.content).toBe(localRequest.uri)
  expect(state.request.item.resourceRequest).toEqual({
    target: { kind: "local" },
    sessionId: "local-session-1",
    uri: "./images/diagram.png",
    basePath: "/work/docs/README.md",
  })
  view.unmount()

  // Reopening in the popped-out window reloads the full local file cleanly using the preserved resourceRequest.
  const reopened = mount(PreviewViewer, {
    attachTo: document.body,
    props: {
      ...state.request.item,
      api,
      mode: "tab",
    },
    global: { plugins: [createPinia(), router, i18n] },
  })
  await flushPromises()
  expect(readResource).toHaveBeenLastCalledWith({
    target: { kind: "local" },
    sessionId: "local-session-1",
    uri: "./images/diagram.png",
    basePath: "/work/docs/README.md",
  })
  expect(reopened.find("img").exists()).toBe(true)
  reopened.unmount()
})

test("masks the HTML preview iframe during splitter drags", async () => {
  const pinia = createPinia()
  const view = mount(PreviewViewer, {
    attachTo: document.body,
    props: {
      filename: "index.html",
      text: "<!doctype html><html><body><h1>Hello</h1></body></html>",
      mimeType: "text/html",
      mode: "tab",
    },
    global: { plugins: [pinia, router, i18n] },
  })
  await flushPromises()
  await view.get('[data-preview-action="preview-html"]').trigger("click")
  await flushPromises()
  const frame = view.get("iframe[data-html-preview]")
  expect(frame.classes()).not.toContain("pointer-events-none")
  const sash = document.createElement("div")
  sash.className = "dv-sash"
  document.body.appendChild(sash)
  sash.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
  await flushPromises()
  expect(view.get("iframe[data-html-preview]").classes()).toContain("pointer-events-none")
  document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
  await flushPromises()
  expect(view.get("iframe[data-html-preview]").classes()).not.toContain("pointer-events-none")
  sash.remove()
  view.unmount()
})
