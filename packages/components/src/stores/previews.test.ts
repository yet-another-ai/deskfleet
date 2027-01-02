import { getClient } from "@deskfleet/client/platform"
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest"
import { mermaidUiPlugin } from "../plugins/mermaid/plugin.ts"
import { previewUiPlugin } from "../plugins/preview/plugin.ts"
import { router } from "../router/index.ts"
import { previewResourceRequestToQuery, type PreviewDescriptor } from "../services/preview.ts"
import { createTestUiShell, type TestUiShellContext } from "../test/ui-shell.ts"
import { closeFocusedPreview, focusPreview, focusedPreviewFromRoute, locatePreviewInMainView, pendingPreviewLocate, performPreviewLocateDom } from "./previews.ts"

vi.mock("../router/index.ts", async () => {
  const { createMemoryHistory, createRouter } = await import("vue-router")
  return { router: createRouter({ history: createMemoryHistory(), routes: [
    { name: "session", path: "/sessions/:sessionId", component: {} },
    { name: "super-agent", path: "/super-agent", component: {} },
  ] }) }
})
const layout = vi.hoisted(() => ({ compact: false, sidebarOpen: false }))
vi.mock("./layout.ts", () => ({ useLayoutStore: () => layout }))

let uiShell: TestUiShellContext | undefined
beforeAll(async () => {
  uiShell = await createTestUiShell({ api: getClient(), uiPlugins: [previewUiPlugin, mermaidUiPlugin] })
})
afterAll(async () => {
  await uiShell?.dispose()
  uiShell = undefined
})

beforeEach(async () => {
  pendingPreviewLocate.value = null
  await router.replace("/sessions/current")
})

const item: PreviewDescriptor = {
  kind: "docx",
  content: "/work/项目方案.docx",
  source: { sessionId: "session-origin", entryId: "entry", itemId: "file" },
  resourceRequest: {
    target: { kind: "machine", teamId: "team-origin", machineId: "machine-origin" },
    sessionId: "session-origin",
    uri: "/work/项目方案.docx",
  },
}

test("focus navigation restores the original file request independently of the active Session", async () => {
  await focusPreview(item)
  const restored = focusedPreviewFromRoute(router.currentRoute.value)
  expect(restored).toMatchObject({ kind: item.kind, content: item.content, resourceRequest: item.resourceRequest })
  expect(restored?.resourceRequest?.sessionId).toBe("session-origin")
})

test("focusing a URL clears any previous file request from the route", async () => {
  await router.replace({ query: { ...previewResourceRequestToQuery(item.resourceRequest), unrelated: "retained" } })
  await focusPreview({ kind: "image", content: "https://example.test/image.png" })
  const navigation = router.currentRoute.value
  expect(navigation.query.unrelated).toBe("retained")
  expect(focusedPreviewFromRoute({ params: {}, query: navigation.query })?.resourceRequest).toBeUndefined()
  expect(navigation.query.fileTarget).toBeUndefined()
  expect(navigation.query.fileUri).toBeUndefined()
})

test("focus navigation round-trips inline text previews independently of resource content", async () => {
  await focusPreview({ kind: "mermaid", text: "graph TD; A --> B", source: { entryId: "e1", itemId: "mermaid-0" } })
  const navigation = router.currentRoute.value
  expect(navigation.query.preview).toBeUndefined()
  expect(navigation.query.previewText).toBe("graph TD; A --> B")
  expect(focusedPreviewFromRoute({ params: { sessionId: "current" }, query: navigation.query })).toEqual({
    kind: "mermaid",
    text: "graph TD; A --> B",
    source: { sessionId: "current", entryId: "e1", itemId: "mermaid-0" },
  })
})

test("closing a preview opened from this conversation pops exactly one entry and retains its query and hash", async () => {
  const conversation = "/super-agent?session=example#message"
  await router.push(conversation)
  await focusPreview(item)
  expect(layout.sidebarOpen).toBe(false)
  expect(router.currentRoute.value.hash).toBe("#message")
  await focusPreview({ kind: "image", content: "second.png" })
  const preview = router.currentRoute.value.fullPath
  // The web hash history tracks the preceding URL in state.back.
  router.options.history.replace(preview, { back: conversation })
  const back = vi.spyOn(router, "back")
  await Promise.all([closeFocusedPreview(), closeFocusedPreview()])
  expect(back).toHaveBeenCalledOnce()
  expect(router.currentRoute.value.fullPath).toBe(conversation)
  router.forward()
  await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe(preview))
})

test.each([null, "/sessions/elsewhere", "/sessions/current?tab=other#message"])(
  "closing a focused deep link with previous entry %s replaces only the preview",
  async previous => {
    const conversation = "/sessions/current?entry=10&filter=a&filter=b#message"
    await router.replace(conversation)
    await focusPreview(item)
    router.options.history.replace(router.currentRoute.value.fullPath, { back: previous })
    const replace = vi.spyOn(router, "replace")
    await closeFocusedPreview()
    expect(replace).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.fullPath).toBe(conversation)
  },
)

test("locating the original message keeps the current Session context or navigates to a different source Session", async () => {
  const conversation = "/sessions/current?team=4&machine=8#message"
  await router.replace(conversation)
  await focusPreview(item)
  await locatePreviewInMainView("image.png", { sessionId: "current", entryId: "10" })
  expect(router.currentRoute.value.fullPath).toBe(conversation)
  expect(pendingPreviewLocate.value?.entryId).toBe("10")

  await focusPreview(item)
  await locatePreviewInMainView("image.png", { sessionId: "origin", entryId: "20" })
  expect(router.currentRoute.value.fullPath).toBe("/sessions/origin")
  expect(pendingPreviewLocate.value?.entryId).toBe("20")
})

test("dismissal cancels an explicit locate that is still navigating back to the conversation", async () => {
  const conversation = router.currentRoute.value.fullPath
  await focusPreview(item)
  router.options.history.replace(router.currentRoute.value.fullPath, { back: conversation })
  const entry = document.createElement("div")
  entry.dataset.conversationEntry = "previous-message"
  document.body.append(entry)
  try {
    const locate = locatePreviewInMainView("older.png", { sessionId: "current", entryId: "previous-message" })
    await closeFocusedPreview()
    expect(await locate).toBe(false)
    expect(entry.dataset.previewLocated).toBeUndefined()
    expect(router.currentRoute.value.fullPath).toBe(conversation)
  } finally { entry.remove() }
})

test("an explicit locate succeeds when the conversation pane already found its target", async () => {
  const entry = document.createElement("div")
  entry.dataset.conversationEntry = "loaded-message"
  document.body.append(entry)
  try {
    const locate = locatePreviewInMainView("photo.png", { sessionId: "current", entryId: "loaded-message" })
    expect(performPreviewLocateDom()).toBe(true)
    expect(await locate).toBe(true)
  } finally { entry.remove() }
})
