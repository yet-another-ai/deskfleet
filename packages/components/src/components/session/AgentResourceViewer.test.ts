import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { getClient } from "@deskfleet/client/platform"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { afterAll, beforeAll, expect, test, vi } from "vitest"
import type { FilesApi, FileResourceRequest, FileTransfer } from "@deskfleet/client/files"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { mermaidUiPlugin } from "../../plugins/mermaid/plugin.ts"
import { previewUiPlugin } from "../../plugins/preview/plugin.ts"
import { highlighter } from "../../services/code-highlight.ts"
import * as mermaidService from "../../plugins/mermaid/mermaid.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import AgentMarkdown from "./AgentMarkdown.vue"
import AgentResourceViewer from "./AgentResourceViewer.vue"
import ImagePreview from "./ImagePreview.vue"
import PreviewViewer from "./PreviewViewer.vue"

let uiShell: TestUiShellContext | undefined
beforeAll(async () => {
  uiShell = await createTestUiShell({ api: getClient(), uiPlugins: [previewUiPlugin, mermaidUiPlugin] })
})
afterAll(async () => {
  await uiShell?.dispose()
  uiShell = undefined
})

const request: FileResourceRequest = { target: { kind: "machine", teamId: "team", machineId: "machine" }, sessionId: "session", uri: "src" }
function render(api: Partial<FilesApi>, selected = request, mode: "dialog" | "tab" = "dialog", platform?: DeskfleetDesktopApi["platform"]) {
  const provide = platform ? { [platformClientKey as symbol]: { ...getClient(), platform } } : undefined
  return mount(AgentResourceViewer, { props: { api: api as FilesApi, request: selected, mode }, global: { plugins: [i18n], provide, stubs: { Teleport: { template: "<slot />" } } }, attachTo: document.body })
}

function renderText(name: string, text: string, uri = name) {
  return render({
    resolveResource: vi.fn().mockResolvedValue({ name, path: `/work/${name}`, kind: "file" }),
    readResource: vi.fn().mockResolvedValue({ name, data: new TextEncoder().encode(text), mimeType: "application/octet-stream" }),
  }, { ...request, uri })
}

test.each(["dialog", "tab"] as const)("renders a resolved CSV resource as a table in %s mode", async mode => {
  const name = "report.CSV"
  const selected = { ...request, uri: "file:///work/report.CSV" }
  const data = new TextEncoder().encode('\uFEFF项目,备注,完成\r\n"桌面, Web","他说 ""好了""\n第二行",\r\n<em>Test</em>,待办\r\n')
  const resolveResource = vi.fn().mockResolvedValue({ name, path: "/work/report.CSV", kind: "file" })
  const readResource = vi.fn().mockResolvedValue({ name, data, mimeType: "text/plain" })
  const view = render({ resolveResource, readResource }, selected, mode)
  await flushPromises()

  const table = view.get("[data-csv-preview] table")
  expect(table.attributes("aria-label")).toBe(name)
  expect(table.findAll("th").map(cell => cell.text())).toEqual(["项目", "备注", "完成"])
  expect(table.findAll("tbody tr").map(row => row.findAll("td").map(cell => cell.element.textContent))).toEqual([
    ["桌面, Web", '他说 "好了"\n第二行', ""],
    ["<em>Test</em>", "待办", ""],
  ])
  expect(table.find("em").exists()).toBe(false)
  expect(readResource).toHaveBeenCalledExactlyOnceWith(selected, { onProgress: expect.any(Function) })
  view.unmount()
})

test("CSV links with a line reference open the requested line in source view", async () => {
  const source = 'Name,Note\nAlice,"needs, review"\n'
  const view = renderText("tasks.csv", source, "file:///work/tasks.csv#L2")
  await flushPromises()
  expect(view.find("[data-csv-preview]").exists()).toBe(false)
  expect(view.get("pre code").element.textContent).toBe(source)
  expect(view.get("pre [data-line='2']").classes()).toContain("bg-ui-hover")
  view.unmount()
})

test("highlights the resolved code filename with both themes and retains line navigation", async () => {
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const source = '/* multiline\n * comment */\nconst greeting: string = "你好";\n'
  const view = renderText("main.ts", source, "file:///work/alias#L2-L3")
  await flushPromises()
  expect(view.get("pre code").element.textContent).toBe(source)
  expect(view.findAll("pre code [data-line]").map(line => line.attributes("data-line"))).toEqual(["1", "2", "3"])
  const tokens = view.findAll("pre code span[style]")
  expect(tokens.length).toBeGreaterThan(3)
  const keyword = tokens.find(token => token.text() === "const")!
  const comment = tokens.find(token => token.text().includes("multiline"))!
  expect(keyword.attributes("style")).toContain("--shiki-light:")
  expect(keyword.attributes("style")).toContain("--shiki-dark:")
  expect(keyword.attributes("style")).not.toBe(comment.attributes("style"))
  expect(tokens.find(token => token.text().includes("comment */"))!.attributes("style")).toBe(comment.attributes("style"))
  expect(view.findAll("pre .bg-ui-hover").map(line => line.text())).toEqual(['* comment */', 'const greeting: string = "你好";'])
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "center" })
  expect(scroll.mock.contexts[0]).toBe(view.get("pre .bg-ui-hover").element)
  view.unmount()
})

test.each(["main.ts", "notes.txt", "unknown.custom"])("preserves literal markup and whitespace in %s", async name => {
  const source = '\tconst markup = "<img src=x onerror=alert(1)> & 文本";\r\n\r\n  // end\r\n'
  const view = renderText(name, source)
  await flushPromises()
  expect(view.get("pre code").element.textContent).toBe(source)
  expect(view.find("pre img").exists()).toBe(false)
  expect(view.find("pre code span[style]").exists()).toBe(name === "main.ts")
  view.unmount()
})

test.each(["", "\n\n", "\r\n\r\n"])("preserves empty source lines: %j", async source => {
  const view = renderText("empty.ts", source)
  await flushPromises()
  expect(view.get("pre code").element.textContent).toBe(source)
  expect(view.find('[role="alert"]').exists()).toBe(false)
  view.unmount()
})

test("keeps large source files readable without tokenizing", async () => {
  const tokenize = vi.spyOn(highlighter, "codeToTokens")
  const source = `const value = "${"x".repeat(200_000)}";`
  const view = renderText("large.ts", source)
  await flushPromises()
  expect(view.get("pre code").element.textContent).toBe(source)
  expect(tokenize).not.toHaveBeenCalled()
  view.unmount()
})

test("retains the plain text preview if syntax highlighting fails", async () => {
  vi.spyOn(highlighter, "codeToTokens").mockImplementation(() => { throw new Error("Highlight failed") })
  const source = "const value = 1;\n"
  const view = renderText("main.ts", source)
  await flushPromises()
  expect(view.get("pre code").element.textContent).toBe(source)
  expect(view.find('[role="alert"]').exists()).toBe(false)
  view.unmount()
})

test("opens a directory on the session machine without prompting for a download", async () => {
  const resolveResource = vi.fn().mockResolvedValue({ name: "src", path: "/work/src", kind: "directory" })
  const list = vi.fn().mockResolvedValue({ path: "/work/src", parentPath: "/work", homePath: "/", roots: [], entries: [] })
  const saveResource = vi.fn()
  const view = render({ resolveResource, list, saveResource })
  await flushPromises()
  expect(resolveResource).toHaveBeenCalledWith(request)
  expect(list).toHaveBeenCalledWith(request.target, "/work/src")
  expect(saveResource).not.toHaveBeenCalled()
  view.unmount()
})

test("shows loading progress while reading, hides download until loaded, and triggers a browser download on explicit action", async () => {
  const downloads: { href: string; filename: string }[] = []
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function(this: HTMLAnchorElement) {
    downloads.push({ href: this.href, filename: this.download })
  })
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:main-vue")
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  let finishRead!: (value: { name: string; data: Uint8Array; mimeType: string }) => void
  let reportProgress!: (progress: { transferredBytes: number; totalBytes: number }) => void
  const resolveResource = vi.fn().mockResolvedValue({ name: "main.vue", path: "/work/main.vue", kind: "file", size: 100 })
  const readResource = vi.fn((_req: FileResourceRequest, options?: { onProgress?: (progress: { transferredBytes: number; totalBytes: number }) => void }) => {
    reportProgress = progress => options?.onProgress?.(progress)
    return new Promise<{ name: string; data: Uint8Array; mimeType: string }>(resolve => { finishRead = resolve })
  })
  const saveResource = vi.fn().mockResolvedValue("job")
  const view = render({ resolveResource, readResource, saveResource })
  await flushPromises()
  expect(view.findAll("button").find(button => button.text() === "Download")).toBeUndefined()
  expect(view.get('[role="progressbar"]').attributes("aria-valuenow")).toBe("0")
  reportProgress({ transferredBytes: 45, totalBytes: 100 })
  await flushPromises()
  expect(view.get('[role="progressbar"]').attributes("aria-valuenow")).toBe("45")
  expect(view.text()).toContain("45%")

  finishRead({ name: "main.vue", data: new TextEncoder().encode("hello"), mimeType: "application/octet-stream" })
  await flushPromises()
  expect(view.find('[role="progressbar"]').exists()).toBe(false)
  expect(view.text()).toContain("hello")
  expect(downloads).toEqual([])
  await view.findAll("button").find(button => button.text() === "Download")!.trigger("click")
  expect(downloads).toEqual([{ href: "blob:main-vue", filename: "main.vue" }])
  expect(saveResource).not.toHaveBeenCalled()
  view.unmount()
  expect(revokeUrl).toHaveBeenCalledWith("blob:main-vue")
  click.mockRestore()
  createUrl.mockRestore()
  revokeUrl.mockRestore()
})

function mobileHost(files: Partial<FilesApi>) {
  const client = getClient()
  return {
    plugins: [createPinia(), i18n],
    provide: { [platformClientKey as symbol]: { ...client, platform: "web", mobile: true, files: { ...client.files, ...files } } },
    stubs: { Teleport: { inheritAttrs: false, template: "<slot />" } },
  }
}

test.each(["dialog", "tab"] as const)("mobile %s downloads retain the displayed bytes through failure and retry", async mode => {
  const data = new TextEncoder().encode("shown")
  const resolveResource = vi.fn().mockResolvedValue({ name: "notes.txt", path: "/work/notes.txt", kind: "file" })
  const readResource = vi.fn().mockResolvedValue({ data, name: "notes.txt", mimeType: "text/plain" })
  const saveBytes = vi.fn().mockRejectedValueOnce(new Error("Disk full")).mockResolvedValueOnce("/Chosen/notes.txt")
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  const view = mount(AgentResourceViewer, {
    props: { request: { ...request, uri: "notes.txt" }, mode },
    global: mobileHost({ resolveResource, readResource, saveBytes }), attachTo: document.body,
  })
  await flushPromises()
  expect(saveBytes).not.toHaveBeenCalled()
  await view.get('[data-preview-action="download"]').trigger("click")
  await flushPromises()
  expect(saveBytes).toHaveBeenCalledExactlyOnceWith("notes.txt", data)
  expect(view.get('[role="alert"]').text()).toBe("Disk full")
  expect(view.get("pre code").text()).toBe("shown")
  await view.get('[data-preview-action="download"]').trigger("click")
  await flushPromises()
  expect(view.find('[role="alert"]').exists()).toBe(false)
  expect(saveBytes).toHaveBeenCalledTimes(2)
  expect(readResource).toHaveBeenCalledOnce()
  expect(click).not.toHaveBeenCalled()
  view.unmount()
})

test("mobile attachments without a resource request use the host file picker even for unsupported formats", async () => {
  const file = { name: "output.bin", mimeType: "application/octet-stream", data: new Uint8Array([0, 255]) }
  const saveBytes = vi.fn().mockResolvedValue(null)
  const view = mount(AgentResourceViewer, { props: { file }, global: mobileHost({ saveBytes }), attachTo: document.body })
  await flushPromises()
  const message = view.get('[role="alert"]').text()
  await view.get('[data-preview-action="download"]').trigger("click")
  await flushPromises()
  expect(saveBytes).toHaveBeenCalledExactlyOnceWith(file.name, file.data)
  expect(view.get('[role="alert"]').text()).toBe(message)
  view.unmount()
})

test("a mobile inline image shares natively when shareFile is provided and suppresses touch peek", async () => {
  const content = "data:image/png;base64,AP8="
  vi.mocked(fetch).mockResolvedValueOnce(new Response(new Uint8Array([0, 255]), { headers: { "content-type": "image/png" } }))
  const shareFile = vi.fn().mockResolvedValue(undefined)
  const saveBytes = vi.fn()
  const client = getClient()
  const view = mount(PreviewViewer, {
    props: { kind: "image", content, title: "Image" },
    global: {
      plugins: [createPinia(), i18n],
      provide: {
        [platformClientKey as symbol]: {
          ...client,
          platform: "web",
          mobile: true,
          application: { restart: async () => {}, shareFile },
          files: { ...client.files, saveBytes },
        },
      },
      stubs: { Teleport: { inheritAttrs: false, template: "<slot />" } },
    },
    attachTo: document.body,
  })
  await view.get('[data-preview-action="download"]').trigger("click")
  await flushPromises()
  expect(shareFile).toHaveBeenCalledExactlyOnceWith({ name: "Image.png", data: new Uint8Array([0, 255]), mimeType: "image/png" })
  expect(saveBytes).not.toHaveBeenCalled()
  view.unmount()

  const image = mount(ImagePreview, {
    props: { src: content, alt: "Screenshot", mode: "inline" },
    global: { plugins: [createPinia(), i18n] },
  })
  const canvas = image.get("[data-preview-canvas]")
  expect(canvas.classes()).toContain("[-webkit-touch-callout:none]")
  expect(image.get("img").classes()).toEqual(expect.arrayContaining(["[-webkit-touch-callout:none]", "[-webkit-user-drag:none]"]))
  const touchContext = Object.assign(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }), { pointerType: "touch" })
  canvas.element.dispatchEvent(touchContext)
  expect(touchContext.defaultPrevented).toBe(true)
  const mouseContext = Object.assign(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }), { pointerType: "mouse" })
  canvas.element.dispatchEvent(mouseContext)
  expect(mouseContext.defaultPrevented).toBe(false)
  image.unmount()
})

test("a mobile inline image downloads the data URL as a named image", async () => {
  const content = "data:image/png;base64,AP8="
  vi.mocked(fetch).mockResolvedValueOnce(new Response(new Uint8Array([0, 255]), { headers: { "content-type": "image/png" } }))
  const saveBytes = vi.fn().mockResolvedValue("/Chosen/Image.png")
  const view = mount(PreviewViewer, {
    props: { kind: "image", content, title: "Image" },
    global: mobileHost({ saveBytes }), attachTo: document.body,
  })
  await view.get('[data-preview-action="download"]').trigger("click")
  await flushPromises()
  expect(fetch).toHaveBeenCalledWith(content)
  expect(saveBytes).toHaveBeenCalledExactlyOnceWith("Image.png", new Uint8Array([0, 255]))
  view.unmount()
})

test.each(["dialog", "tab"] as const)("streams the resolved video and queues its original file for download in %s mode", async mode => {
  const media = { id: "media-1", name: "recording.MP4", mimeType: "video/mp4", url: "deskfleet-media://preview/media-1" }
  const resolveResource = vi.fn().mockResolvedValue({ name: media.name, path: "/work/recording.MP4", kind: "file", size: 2 ** 33 })
  const openMedia = vi.fn().mockResolvedValue(media)
  const releaseMedia = vi.fn().mockResolvedValue(undefined)
  const readResource = vi.fn(), saveResource = vi.fn().mockResolvedValue("job")
  const createUrl = vi.spyOn(URL, "createObjectURL")
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  // The Session link itself has no extension.
  const job: FileTransfer = {
    id: "job", name: media.name, kind: "file",
    source: { target: request.target, path: "/work/recording.MP4" }, destination: { target: { kind: "local" }, path: "/Downloads" },
    state: "conflict", error: "An item with this name already exists", totalBytes: 2 ** 33, transferredBytes: 0, bytesPerSecond: 0,
  }
  const retry = vi.fn<FilesApi["retry"]>().mockResolvedValue(undefined)
  const view = render({
    resolveResource, openMedia, releaseMedia, readResource, saveResource,
    transfers: async () => [job], onChanged: () => () => {}, retry,
  }, request, mode)
  await flushPromises()
  expect(openMedia).toHaveBeenCalledExactlyOnceWith(request)
  expect(view.get("video").attributes()).toMatchObject({ src: media.url, preload: "metadata" })
  expect(view.get("video").attributes("loading")).toBeUndefined()
  await view.get('[data-preview-action="download"]').trigger("click")
  await flushPromises()
  expect(saveResource).toHaveBeenCalledExactlyOnceWith(request)
  const row = view.get('[data-transfer-id="job"]')
  await row.findAll("button").find(button => button.text() === "Keep both")!.trigger("click")
  expect(retry).toHaveBeenCalledExactlyOnceWith(job.id, "rename")
  expect(openMedia).toHaveBeenCalledOnce()
  expect(click).not.toHaveBeenCalled()
  expect(readResource).not.toHaveBeenCalled()
  expect(createUrl).not.toHaveBeenCalled()
  view.unmount()
  expect(releaseMedia).toHaveBeenCalledExactlyOnceWith(media.id)
})

test.each(["dialog", "tab"] as const)("resolves an oversized remote download's name conflict inside the %s preview", async mode => {
  const size = 17 * 1024 * 1024
  const selected = { ...request, uri: "/work/方案.pptx" }
  const resolveResource = vi.fn().mockResolvedValue({ name: "方案.pptx", path: selected.uri, kind: "file", size })
  const readResource = vi.fn().mockRejectedValue(new Error("This file is too large to preview. Download it instead."))
  const saveResource = vi.fn().mockResolvedValue("download-job")
  const conflict: FileTransfer = {
    id: "download-job", name: "方案.pptx", kind: "file",
    source: { target: selected.target, path: selected.uri }, destination: { target: { kind: "local" }, path: "/Downloads" },
    state: "conflict", error: "An item with this name already exists", totalBytes: size, transferredBytes: 0, bytesPerSecond: 0,
  }
  const snapshot = Promise.withResolvers<FileTransfer[]>()
  const unsubscribe = vi.fn()
  let publish!: (tasks: FileTransfer[]) => void
  const onChanged: FilesApi["onChanged"] = listener => { publish = listener; return unsubscribe }
  const retry = vi.fn<FilesApi["retry"]>().mockResolvedValue(undefined)
  const createUrl = vi.spyOn(URL, "createObjectURL")
  const view = render({ resolveResource, readResource, saveResource, transfers: () => snapshot.promise, onChanged, retry }, selected, mode)
  await flushPromises()

  expect(view.get('[role="alert"]').text()).toContain("too large to preview")
  expect(saveResource).not.toHaveBeenCalled()
  await view.get('[data-preview-action="download"]').trigger("click")
  await flushPromises()
  expect(saveResource).toHaveBeenCalledExactlyOnceWith(selected)
  expect(createUrl).not.toHaveBeenCalled()
  const tasks = [conflict, { ...conflict, id: "other-download" }]
  if (mode === "dialog") snapshot.resolve(tasks) // Conflict occurred before the picker returned the job ID.
  else {
    publish(tasks)
    snapshot.resolve([]) // Late snapshot must not hide a newer conflict.
  }
  await flushPromises()
  const row = view.get('[data-transfer-id="download-job"]')
  expect(view.find('[data-transfer-id="other-download"]').exists()).toBe(false)
  expect(row.get('[role="alert"]').text()).toBe(conflict.error)
  expect(row.findAll("button").map(button => button.text())).toEqual(["Keep both", "Skip", "Replace"])
  expect(retry).not.toHaveBeenCalled()
  await row.findAll("button").find(button => button.text() === "Replace")!.trigger("click")
  expect(retry).toHaveBeenCalledExactlyOnceWith(conflict.id, "replace")
  publish([{ ...conflict, state: "completed", error: undefined, transferredBytes: size }])
  await flushPromises()
  expect(row.text()).toContain("Complete")
  expect(row.find("button").exists()).toBe(false)
  view.unmount()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test("a dialog downloads the displayed bytes when the host falls back to a small file", async () => {
  const resolveResource = vi.fn().mockResolvedValue({ name: "clip.mp4", path: "/work/clip.mp4", kind: "file" })
  const readResource = vi.fn().mockResolvedValue({ name: "clip.mp4", data: Uint8Array.of(1), mimeType: "video/mp4" })
  const openMedia = vi.fn().mockResolvedValue(null), saveResource = vi.fn()
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:clip")
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  const view = render({ resolveResource, openMedia, releaseMedia: vi.fn(), readResource, saveResource })
  await flushPromises()
  expect(view.get("video").attributes("src")).toBe("blob:clip")
  await view.get('[data-preview-action="download"]').trigger("click")
  expect(click).toHaveBeenCalledOnce()
  expect(saveResource).not.toHaveBeenCalled()
  view.unmount()
})

test("shows a download authorization failure after a file resolved without bypassing the file API", async () => {
  const resolveResource = vi.fn().mockResolvedValue({ name: "report.pptx", path: "/work/report.pptx", kind: "file", size: 17 * 1024 * 1024 })
  const readResource = vi.fn().mockRejectedValue(new Error("This file is too large to preview. Download it instead."))
  const saveResource = vi.fn().mockRejectedValue(new Error("File access has expired"))
  const createUrl = vi.spyOn(URL, "createObjectURL")
  const view = render({ resolveResource, readResource, saveResource }, request, "tab")
  await flushPromises()
  await view.get('[data-preview-action="download"]').trigger("click")
  await flushPromises()

  expect(saveResource).toHaveBeenCalledExactlyOnceWith(request)
  expect(view.get('[role="alert"]').text()).toBe("File access has expired")
  expect(createUrl).not.toHaveBeenCalled()
  view.unmount()
})

test("downloads loaded binary files even when their preview format is unsupported", async () => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:archive")
  const saveResource = vi.fn()
  const view = render({
    resolveResource: vi.fn().mockResolvedValue({ name: "archive.zip", path: "/work/archive.zip", kind: "file" }),
    readResource: vi.fn().mockResolvedValue({ name: "archive.zip", data: new Uint8Array([0x50, 0x4b, 0, 0]), mimeType: "application/octet-stream" }),
    saveResource,
  })
  await flushPromises()

  expect(view.find('[role="alert"]').exists()).toBe(true)
  await view.get('[data-preview-action="download"]').trigger("click")
  expect(click).toHaveBeenCalledOnce()
  expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe("archive.zip")
  expect((click.mock.contexts[0] as HTMLAnchorElement).href).toBe("blob:archive")
  expect(saveResource).not.toHaveBeenCalled()
  view.unmount()
})

test.each([
  ["dialog", "win32", "Show in File Explorer"],
  ["tab", "darwin", "Show in Finder"],
  ["tab", "linux", "Show in File Manager"],
] as const)("opens and reveals local unsupported files instead of downloading (%s, %s)", async (mode, platform, expectedLabel) => {
  const openResource = vi.fn().mockRejectedValue(new Error("No application is associated with this file"))
  const revealResource = vi.fn().mockResolvedValue(undefined)
  const saveResource = vi.fn()
  const createUrl = vi.spyOn(URL, "createObjectURL")
  const view = render({
    resolveResource: vi.fn().mockResolvedValue({ name: "archive.ipa", path: "/tmp/archive.ipa", kind: "file", canOpen: true }),
    readResource: vi.fn().mockResolvedValue({ name: "archive.ipa", data: new Uint8Array([0x50, 0x4b, 0, 0]), mimeType: "application/octet-stream", canOpen: true }),
    openResource, revealResource, saveResource,
  }, request, mode, platform)
  await flushPromises()
  expect(view.get('[role="alert"]').text()).toContain("open it in another application")
  expect(view.find('[data-preview-action="download"]').exists()).toBe(false)
  const container = mode === "tab" ? view.get("[data-preview-error-actions]") : view
  if (mode === "tab") {
    expect(view.get('header [data-preview-action="reveal"]').attributes("aria-label")).toBe(expectedLabel)
    expect(view.get('header [data-preview-action="reveal"]').text()).toBe("")
    expect(view.get('header [data-preview-action="open"]').attributes("aria-label")).toBe("Open")
  }
  expect(container.get('[data-preview-action="reveal"]').text()).toBe(expectedLabel)
  await container.get('[data-preview-action="reveal"]').trigger("click")
  await container.get('[data-preview-action="open"]').trigger("click")
  await flushPromises()
  expect(revealResource).toHaveBeenCalledExactlyOnceWith(request)
  expect(openResource).toHaveBeenCalledExactlyOnceWith(request)
  expect(saveResource).not.toHaveBeenCalled()
  expect(createUrl).not.toHaveBeenCalled()
  expect(view.get('[role="alert"]').text()).toBe("No application is associated with this file")
  view.unmount()
})

test.each(["dialog", "tab"] as const)("shows resolution errors without offering a download in %s mode", async mode => {
  const saveResource = vi.fn()
  const view = render({ resolveResource: vi.fn().mockRejectedValue(new Error("File path is outside the authorized folder")), saveResource }, request, mode)
  await flushPromises()
  expect(view.get('[role="alert"]').text()).toContain("File path is outside the authorized folder")
  expect(view.find('[data-preview-action="download"]').exists()).toBe(false)
  expect(saveResource).not.toHaveBeenCalled()
  view.unmount()
})

test.each([
  "main.ts:2", "main.ts:2:4", "main.ts#L2", "main.ts#L2-L2",
  "C:/work/main.ts:2:4", "file:///work/main.ts#L2", "main.ts:3#L2",
])("highlights and scrolls to the requested line in %s", async uri => {
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const resolveResource = vi.fn().mockResolvedValue({ name: "main.ts", path: "/work/main.ts", kind: "file" })
  const readResource = vi.fn().mockResolvedValue({ name: "main.ts", data: new TextEncoder().encode("first\nsecond\nthird"), mimeType: "text/plain" })
  const selected = { ...request, uri }
  const view = render({ resolveResource, readResource }, selected)
  await flushPromises()
  expect(view.findAll("pre .bg-ui-hover").map(line => line.text())).toEqual(["second"])
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "center" })
  expect(scroll.mock.contexts[0]).toBe(view.get("pre .bg-ui-hover").element)
  expect(resolveResource).toHaveBeenCalledWith(selected)
  expect(readResource).toHaveBeenCalledWith(selected, { onProgress: expect.any(Function) })
  view.unmount()
})

test("highlights a requested line range and scrolls to its first line", async () => {
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const view = render({ resolveResource: vi.fn().mockResolvedValue({ name: "main.ts", path: "/work/main.ts", kind: "file" }), readResource: vi.fn().mockResolvedValue({ name: "main.ts", data: new TextEncoder().encode("first\nsecond\nthird\nfourth"), mimeType: "text/plain" }) }, { ...request, uri: "main.ts#L2-L3" })
  await flushPromises()
  const highlighted = view.findAll("pre .bg-ui-hover")
  expect(highlighted.map(line => line.text())).toEqual(["second", "third"])
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "center" })
  expect(scroll.mock.contexts[0]).toBe(highlighted[0]!.element)
  view.unmount()
})

test.each(["main.ts#L20", "main.ts#L3-L2", "literal%23L2", "literal%3A2"])("does not select another line for %s", async uri => {
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const view = render({ resolveResource: vi.fn().mockResolvedValue({ name: "main.ts", path: "/work/main.ts", kind: "file" }), readResource: vi.fn().mockResolvedValue({ name: "main.ts", data: new TextEncoder().encode("first\nsecond\nthird"), mimeType: "text/plain" }) }, { ...request, uri })
  await flushPromises()
  expect(view.text()).toContain("second")
  expect(view.find("pre .bg-ui-hover").exists()).toBe(false)
  expect(scroll).not.toHaveBeenCalled()
  view.unmount()
})

test("renders media, line-highlighted code, and workspace authorization errors inside a preview tab", async () => {
  const downloads: { href: string; filename: string }[] = []
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function(this: HTMLAnchorElement) {
    downloads.push({ href: this.href, filename: this.download })
  })
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:clip")
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  const resolveResource = vi.fn().mockResolvedValue({ name: "clip.mp4", path: "/work/clip.mp4", kind: "file" })
  const readResource = vi.fn().mockResolvedValue({ name: "clip.mp4", data: new Uint8Array([1, 2, 3]), mimeType: "video/mp4" })
  const saveResource = vi.fn()
  const mediaView = mount(AgentResourceViewer, {
    props: { api: { resolveResource, readResource, saveResource } as unknown as FilesApi, request: { ...request, uri: "file:///work/clip.mp4" }, mode: "tab" },
    global: { plugins: [i18n], stubs: { Teleport: { template: "<slot />" } } },
    attachTo: document.body,
  })
  await flushPromises()
  expect(mediaView.find('[data-resource-viewer-mode="tab"]').exists()).toBe(true)
  expect(mediaView.get("video").attributes("src")).toBe("blob:clip")
  expect(mediaView.find("pre code").exists()).toBe(false)
  expect(create).toHaveBeenCalledOnce()
  await mediaView.get('[data-preview-action="download"]').trigger("click")
  expect(downloads).toEqual([{ href: "blob:clip", filename: "clip.mp4" }])
  expect(saveResource).not.toHaveBeenCalled()
  mediaView.unmount()
  expect(revoke).toHaveBeenCalledWith("blob:clip")
  click.mockRestore()

  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const codeView = mount(AgentResourceViewer, {
    props: {
      api: {
        resolveResource: vi.fn().mockResolvedValue({ name: "deskfleet.svg", path: "/work/deskfleet.svg", kind: "file" }),
        readResource: vi.fn().mockResolvedValue({ name: "deskfleet.svg", data: new TextEncoder().encode("<svg>\n  <path />\n</svg>"), mimeType: "image/svg+xml" }),
      } as unknown as FilesApi,
      request: { ...request, uri: "./deskfleet.svg#L2-L2" },
      mode: "tab",
    },
    global: { plugins: [i18n], stubs: { Teleport: { template: "<slot />" } } },
    attachTo: document.body,
  })
  await flushPromises()
  expect(codeView.findAll("pre .bg-ui-hover").map(line => line.text())).toEqual(["<path />"])
  expect(codeView.findAll("pre code [data-line]").map(line => line.attributes("data-line"))).toEqual(["1", "2", "3"])
  expect(scroll).toHaveBeenCalledWith({ block: "center" })
  expect(codeView.find('[data-preview-action="download"]').exists()).toBe(true)
  codeView.unmount()

  const deniedView = mount(AgentResourceViewer, {
    props: {
      api: {
        resolveResource: vi.fn().mockRejectedValue(new Error("File path is outside the authorized folder")),
      } as unknown as FilesApi,
      request: { ...request, uri: "file:///etc/passwd" },
      mode: "tab",
    },
    global: { plugins: [i18n], stubs: { Teleport: { template: "<slot />" } } },
    attachTo: document.body,
  })
  await flushPromises()
  expect(deniedView.get('[role="alert"]').text()).toContain("File path is outside the authorized folder")
  expect(deniedView.find('[data-preview-action="download"]').exists()).toBe(false)
  deniedView.unmount()
})

test.each([
  ["index.html", "tab"],
  ["report.htm", "dialog"],
] as const)("defaults %s to highlighted source and toggles into a sandboxed HTML preview (%s mode)", async (name, mode) => {
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const html = "<!doctype html>\n<html>\n<body><h1>Hello</h1></body>\n</html>"
  const view = render({
    resolveResource: vi.fn().mockResolvedValue({ name, path: `/work/${name}`, kind: "file" }),
    readResource: vi.fn().mockResolvedValue({ name, data: new TextEncoder().encode(html), mimeType: "text/html" }),
  }, { ...request, uri: `${name}#L3` }, mode)
  await flushPromises()

  expect(view.get("pre code").element.textContent).toBe(html)
  expect(view.find("pre code span[style]").exists()).toBe(true)
  expect(view.find("iframe[data-html-preview]").exists()).toBe(false)
  expect(scroll).toHaveBeenCalledTimes(1)

  await view.get('[data-preview-action="preview-html"]').trigger("click")
  await flushPromises()

  expect(view.find("pre code").exists()).toBe(false)
  const frame = view.get("iframe[data-html-preview]")
  expect(frame.attributes("src")).toBe(`${import.meta.env.BASE_URL}html-preview.html`)
  expect(frame.attributes("srcdoc")).toBeUndefined()
  expect(frame.attributes("sandbox")).toBe("allow-scripts allow-forms")
  expect(frame.attributes("sandbox")).not.toContain("allow-same-origin")

  const postMessage = vi.fn()
  Object.defineProperty(frame.element, "contentWindow", { value: { postMessage }, configurable: true })
  await frame.trigger("load")
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ html }, "*")
  await frame.trigger("load")
  expect(postMessage).toHaveBeenCalledTimes(2)

  await view.get('[data-preview-action="source"]').trigger("click")
  await flushPromises()

  expect(view.find("iframe[data-html-preview]").exists()).toBe(false)
  expect(view.get("pre code").element.textContent).toBe(html)
  expect(scroll).toHaveBeenCalledTimes(2)
  view.unmount()
})

test.each([
  ["README.md", "tab"],
  ["notes.markdown", "dialog"],
] as const)("defaults %s to highlighted source and toggles into Markdown preview (%s mode)", async (name, mode) => {
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const markdown = "# Heading\n\nBody\n"
  const api = {
    resolveResource: vi.fn().mockResolvedValue({ name, path: `/work/docs/${name}`, kind: "file" }),
    readResource: vi.fn().mockResolvedValue({ name, data: new TextEncoder().encode(markdown), mimeType: "text/markdown" }),
  }
  const view = render(api, { ...request, uri: `docs/${name}#L3` }, mode)
  await flushPromises()

  expect(view.get("pre code").element.textContent).toBe(markdown)
  expect(view.find("pre code span[style]").exists()).toBe(true)
  expect(view.find("[data-markdown-preview]").exists()).toBe(false)
  expect(scroll).toHaveBeenCalledTimes(1)

  const previewButton = view.get('[data-preview-action="preview-markdown"]')
  expect(previewButton.text()).toBe("Preview")
  expect(previewButton.attributes("aria-pressed")).toBe("false")
  expect(view.get('[data-preview-action="source"]').attributes("aria-pressed")).toBe("true")
  await previewButton.trigger("click")
  await vi.waitFor(() => expect(view.findComponent(AgentMarkdown).exists()).toBe(true))

  expect(view.find("pre code").exists()).toBe(false)
  expect(view.getComponent(AgentMarkdown).props()).toMatchObject({
    text: markdown,
    api,
    basePath: `/work/docs/${name}`,
  })

  const sourceButton = view.get('[data-preview-action="source"]')
  expect(sourceButton.text()).toBe("Source")
  expect(sourceButton.attributes("aria-pressed")).toBe("false")
  expect(view.get('[data-preview-action="preview-markdown"]').attributes("aria-pressed")).toBe("true")
  await sourceButton.trigger("click")
  await flushPromises()

  expect(view.find("[data-markdown-preview]").exists()).toBe(false)
  expect(view.get("pre code").element.textContent).toBe(markdown)
  expect(scroll).toHaveBeenCalledTimes(2)
  view.unmount()
})

test("passes the Markdown file path as basePath when loading relative images in preview mode", async () => {
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:diagram")
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  const markdown = "![Diagram](./diagram.png)\n"
  const readResource = vi.fn().mockImplementation(async (req: FileResourceRequest) => {
    if (req.uri === "docs/guide/intro.md") {
      return { name: "intro.md", data: new TextEncoder().encode(markdown), mimeType: "text/markdown" }
    }
    return { name: "diagram.png", data: new Uint8Array([1, 2, 3]), mimeType: "image/png" }
  })
  const view = render({
    resolveResource: vi.fn().mockResolvedValue({ name: "intro.md", path: "/work/docs/guide/intro.md", kind: "file" }),
    readResource,
  }, { ...request, uri: "docs/guide/intro.md" }, "tab")
  await flushPromises()

  await view.get('[data-preview-action="preview-markdown"]').trigger("click")
  await vi.waitFor(() => expect(view.find("[data-markdown-preview] img").exists()).toBe(true))

  expect(readResource).toHaveBeenCalledWith({
    target: request.target,
    sessionId: request.sessionId,
    uri: "./diagram.png",
    basePath: "/work/docs/guide/intro.md",
  })
  expect(view.get("[data-markdown-preview] img").attributes("src")).toBe("blob:diagram")
  view.unmount()
  expect(revokeUrl).toHaveBeenCalledWith("blob:diagram")
  createUrl.mockRestore()
  revokeUrl.mockRestore()
})

test("defaults SVG to rendered image with canvas actions and switches bidirectionally to XML source", async () => {
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:logo-svg")
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  const svg = '<svg viewBox="0 0 10 10">\n  <circle cx="5" cy="5" r="4" />\n</svg>'
  const view = render({
    resolveResource: vi.fn().mockResolvedValue({ name: "logo.svg", path: "/work/logo.svg", kind: "file" }),
    readResource: vi.fn().mockResolvedValue({ name: "logo.svg", data: new TextEncoder().encode(svg), mimeType: "image/svg+xml" }),
  }, { ...request, uri: "/work/logo.svg" }, "tab")
  await flushPromises()

  expect(view.get("img").attributes("src")).toBe("blob:logo-svg")
  expect(view.find('[data-preview-action="zoom-in"]').exists()).toBe(true)
  expect(view.get('[data-preview-action="preview-image"]').attributes("aria-pressed")).toBe("true")
  expect(view.get('[data-preview-action="source"]').attributes("aria-pressed")).toBe("false")

  await view.get('[data-preview-action="source"]').trigger("click")
  await flushPromises()
  expect(view.find("img").exists()).toBe(false)
  expect(view.find('[data-preview-action="zoom-in"]').exists()).toBe(false)
  expect(view.get("pre code").element.textContent).toBe(svg)
  expect(view.find("pre code span[style]").exists()).toBe(true)

  await view.get('[data-preview-action="preview-image"]').trigger("click")
  await flushPromises()
  expect(view.get("img").attributes("src")).toBe("blob:logo-svg")
  expect(view.find('[data-preview-action="zoom-in"]').exists()).toBe(true)
  view.unmount()
  expect(revokeUrl).toHaveBeenCalledWith("blob:logo-svg")
  createUrl.mockRestore()
  revokeUrl.mockRestore()
})

test("opens SVG and CSV line anchors in source view while keeping the segmented switch to rendered preview", async () => {
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const csv = "Name,Role\nAlice,Engineer\nBob,Designer\n"
  const view = render({
    resolveResource: vi.fn().mockResolvedValue({ name: "team.csv", path: "/work/team.csv", kind: "file" }),
    readResource: vi.fn().mockResolvedValue({ name: "team.csv", data: new TextEncoder().encode(csv), mimeType: "text/csv" }),
  }, { ...request, uri: "/work/team.csv#L2" }, "tab")
  await flushPromises()

  expect(view.get("pre [data-line='2']").classes()).toContain("bg-ui-hover")
  expect(view.get('[data-preview-action="source"]').attributes("aria-pressed")).toBe("true")
  expect(scroll).toHaveBeenCalledTimes(1)

  await view.get('[data-preview-action="preview-csv"]').trigger("click")
  await flushPromises()
  expect(view.find("pre code").exists()).toBe(false)
  expect(view.get("[data-csv-preview] table").text()).toContain("Alice")

  await view.get('[data-preview-action="source"]').trigger("click")
  await flushPromises()
  expect(view.get("pre [data-line='2']").classes()).toContain("bg-ui-hover")
  expect(scroll).toHaveBeenCalledTimes(2)
  view.unmount()
})

test("renders .mmd files as Mermaid diagrams by default and switches bidirectionally to source", async () => {
  vi.spyOn(mermaidService, "renderMermaidDiagram").mockResolvedValue('<svg data-test-mmd="ok"></svg>')
  const code = "flowchart LR\n  A --> B\n"
  const view = render({
    resolveResource: vi.fn().mockResolvedValue({ name: "arch.mmd", path: "/work/arch.mmd", kind: "file" }),
    readResource: vi.fn().mockResolvedValue({ name: "arch.mmd", data: new TextEncoder().encode(code), mimeType: "text/plain" }),
  }, { ...request, uri: "/work/arch.mmd" }, "tab")
  await flushPromises()

  expect(view.find('svg[data-test-mmd="ok"]').exists()).toBe(true)
  expect(view.find('[data-preview-action="zoom-in"]').exists()).toBe(true)
  expect(view.get('[data-preview-action="preview-mermaid"]').attributes("aria-pressed")).toBe("true")

  await view.get('[data-preview-action="source"]').trigger("click")
  await flushPromises()
  expect(view.find('svg[data-test-mmd="ok"]').exists()).toBe(false)
  expect(view.find('[data-preview-action="zoom-in"]').exists()).toBe(false)
  expect(view.get("pre code").element.textContent).toBe(code)
  view.unmount()
})



