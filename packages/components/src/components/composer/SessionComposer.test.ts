import { client as platformClient, getClient } from "@deskfleet/client/platform"
import type { GithubRepositoryItem } from "@deskfleet/client/central"
import { DOMWrapper, flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { ref } from "vue"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { buildPromptContent, previewPromptContent, sessionTitleFromDraft, type ComposerAttachment } from "../../services/composer-attachments.ts"
import { writeGithubItemDrag } from "../../services/github-composer-reference.ts"
import { buildSuperAgentMessage } from "../../services/super-agent-message.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import type { SessionTarget, WorkspaceLocation } from "../../stores/fleet.ts"
import { catalogFixture, workspaceId } from "../../test/catalog.ts"
import AgentContent from "../session/AgentContent.vue"
import SessionComposer from "./SessionComposer.vue"

let pinia: ReturnType<typeof createPinia> | undefined

function dragEvent(type: string, dataTransfer: DataTransfer): DragEvent {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer })
  return event as DragEvent
}

test("composer leaves tab moves and other non-file drags untouched for the window drop target", async () => {
  pinia = createPinia()
  const wrapper = mount(SessionComposer, {
    props: { location: null },
    global: { plugins: [pinia, router, i18n] },
  })
  const transfer = new DataTransfer()
  // Dockview's HTML5 backend uses an empty text payload and permits only moves.
  transfer.setData("text/plain", "")
  transfer.effectAllowed = "move"
  transfer.dropEffect = "move"
  const received = vi.fn()
  wrapper.element.addEventListener("drop", received)
  await flushPromises()
  try {
    for (const type of ["dragenter", "dragover", "dragleave", "drop"]) {
      const event = dragEvent(type, transfer)
      wrapper.get("textarea").element.dispatchEvent(event)
      await flushPromises()
      expect(event.defaultPrevented).toBe(false)
      expect(transfer.dropEffect).toBe("move")
      expect(wrapper.find(".border-ui-accent").exists()).toBe(false)
    }
    expect(received).toHaveBeenCalledOnce()
    expect(wrapper.emitted("update:attachments")).toBeUndefined()
  } finally {
    wrapper.unmount()
  }
})

test("composer highlights file drags across its children and attaches files with no MIME type", async () => {
  pinia = createPinia()
  const wrapper = mount(SessionComposer, {
    props: { location: null },
    global: { plugins: [pinia, router, i18n] },
  })
  const transfer = new DataTransfer()
  transfer.items.add(new File(["hello"], "README"))
  // happy-dom exposes MIME types here instead of the browser's file marker.
  Object.defineProperty(transfer, "types", { value: ["Files"] })
  const textarea = wrapper.get("textarea").element
  const zone = textarea.parentElement!
  await flushPromises()
  try {
    zone.dispatchEvent(dragEvent("dragenter", transfer))
    textarea.dispatchEvent(dragEvent("dragenter", transfer))
    textarea.dispatchEvent(dragEvent("dragleave", transfer))
    await flushPromises()
    expect(zone.classList.contains("border-ui-accent")).toBe(true)
    zone.dispatchEvent(dragEvent("dragleave", transfer))
    await flushPromises()
    expect(zone.classList.contains("border-ui-accent")).toBe(false)

    for (const type of ["dragenter", "dragover", "drop"]) {
      const event = dragEvent(type, transfer)
      textarea.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      expect(transfer.dropEffect).toBe("copy")
    }
    await flushPromises()
    expect(zone.classList.contains("border-ui-accent")).toBe(false)
    expect(wrapper.emitted("update:attachments")?.[0]?.[0]).toEqual([
      expect.objectContaining({ kind: "local_file", name: "README", size: 5 }),
    ])
  } finally {
    wrapper.unmount()
  }
})

test("a hosted composer submits local attachments without a machine or a text prompt", async () => {
  pinia = createPinia()
  const wrapper = mount(SessionComposer, {
    props: { location: null, hosted: { sessionId: "hosted-session" }, activeTurn: true },
    global: { plugins: [pinia, router, i18n] },
  })
  const transfer = new DataTransfer()
  transfer.items.add(new File(["Review this"], "notes.txt", { type: "text/plain" }))
  Object.defineProperty(transfer, "types", { value: ["Files"] })
  await flushPromises()
  try {
    expect(wrapper.find("[data-composer-attach]").exists()).toBe(true)
    expect(wrapper.find("[data-composer-yolo]").exists()).toBe(false)
    expect(wrapper.get("button.composer-send").attributes("disabled")).toBeDefined()

    wrapper.get("textarea").element.dispatchEvent(dragEvent("drop", transfer))
    await flushPromises()
    const attachments = wrapper.emitted<[ComposerAttachment[]]>("update:attachments")?.[0]?.[0] ?? []
    const file = { type: "file", filename: "notes.txt", mediaType: "text/plain", data: "UmV2aWV3IHRoaXM=" }
    expect(buildSuperAgentMessage("", attachments)).toEqual([file])
    expect(buildSuperAgentMessage(" Check the note ", attachments)).toEqual([file, { type: "text", text: "Check the note" }])
    expect(buildSuperAgentMessage(" Check the note ", [])).toBe("Check the note")
    expect(wrapper.get("button.composer-send").attributes("aria-label")).toBe("Send")
    await wrapper.get("button.composer-send").trigger("click")
    expect(wrapper.emitted("submit")).toEqual([["backlog"]])
  } finally {
    wrapper.unmount()
  }
})

test.each(["issue", "pullRequest"] as const)("a scoped GitHub %s drop attaches one removable snapshot to the draft", async kind => {
  pinia = createPinia()
  const catalog = catalogFixture()
  const scope = { teamId: catalog.teamId, machineId: catalog.machineId, workspaceId }
  const location: WorkspaceLocation = {
    machine: yoloLocation.machine,
    workspace: { id: workspaceId, name: "DeskFleet", directories: [{ path: "/repo" }], sessions: [], terminals: [] },
  }
  const wrapper = mount(SessionComposer, {
    props: { location },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })
  useFleetStore(pinia).catalog = catalog
  await flushPromises()
  const item: GithubRepositoryItem = { kind, state: kind === "issue" ? "closed" : "merged", number: 12, repository: "acme/app", title: "Fix toolbar",
    url: `https://github.com/acme/app/${kind === "issue" ? "issues" : "pull"}/12`, body: "Reproduce by opening a Session." }
  const drop = async (source: typeof scope, value = item) => {
    const transfer = new DataTransfer()
    writeGithubItemDrag(transfer, source, value)
    wrapper.get("textarea").element.dispatchEvent(dragEvent("drop", transfer))
    await flushPromises()
  }
  try {
    for (const field of ["teamId", "machineId", "workspaceId"]) await drop({ ...scope, [field]: "different" })
    await drop(scope, { ...item, url: "file:///some/file" })
    expect(wrapper.find("[data-attachment-kind=github]").exists()).toBe(false)
    await drop(scope)
    await drop(scope)
    expect(wrapper.findAll("[data-attachment-kind=github]")).toHaveLength(1)
    expect(wrapper.get("[data-attachment-kind=github]").text()).toBe("acme/app#12 · Fix toolbar")
    await wrapper.get(".composer-send").trigger("click")
    expect(wrapper.emitted("submit")).toEqual([["backlog"]])
    const attachments = wrapper.emitted<[ComposerAttachment[]]>("update:attachments")!.at(-1)![0]
    const text = `${kind === "issue" ? "GitHub Issue" : "GitHub Pull Request"} acme/app#12 · Fix toolbar\n${item.url}\n\n${item.body}`
    const blocks = [{ type: "resource", resource: { uri: item.url, mimeType: "text/markdown", text } }]
    expect(previewPromptContent("", attachments)).toEqual(blocks)
    const content = await buildPromptContent({ draft: "", attachments, sessionId: "123" })
    expect(content).toEqual(blocks)
    const message = mount(AgentContent, { props: { content }, global: { plugins: [i18n] } })
    try {
      expect(message.get("button").text()).toContain("acme/app#12 · Fix toolbar")
      expect(message.get("a").attributes("href")).toBe(item.url)
      await message.get("button").trigger("click")
      expect(message.get("pre").text()).toContain(item.body)
    } finally { message.unmount() }
    expect(sessionTitleFromDraft("", attachments)).toBe("acme/app#12 · Fix toolbar")
    await wrapper.get("[data-attachment-kind=github] button").trigger("click")
    expect(wrapper.find("[data-attachment-kind=github]").exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

afterEach(() => {
  if (pinia) disposePinia(pinia)
  pinia = undefined
  vi.restoreAllMocks()
})

const yoloLocation: SessionTarget = {
  machine: { id: "local-daemon", name: "Host", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] },
  session: { id: "yolo-session", title: "YOLO confirmation", provider: "codex", archiveState: "active", context: "directory" },
}

test.each(["resolve", "reject"] as const)("an old file read cannot affect another draft or a return visit (%s)", async outcome => {
  pinia = createPinia()
  const wrapper = mount(SessionComposer, {
    props: { location: yoloLocation, modelValue: "Keep typing" },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })
  const gate = Promise.withResolvers<ArrayBuffer>()
  const file = new File(["abc"], "image.png", { type: "image/png" })
  const read = vi.spyOn(file, "arrayBuffer").mockReturnValue(gate.promise)
  const input = wrapper.get<HTMLInputElement>("[data-composer-file-input]")
  Object.defineProperty(input.element, "files", { value: [file] })
  const send = () => wrapper.get<HTMLButtonElement>(".composer-send").element
  try {
    await input.trigger("change")
    await flushPromises()
    expect(read).toHaveBeenCalledOnce()
    expect(send().disabled).toBe(true)
    await wrapper.setProps({ location: { ...yoloLocation, session: { ...yoloLocation.session!, id: "other" } } })
    expect(send().disabled).toBe(false)
    await wrapper.setProps({ location: yoloLocation })
    if (outcome === "resolve") gate.resolve(new ArrayBuffer(3))
    else gate.reject(new Error("Old draft failed"))
    await flushPromises()
    expect(wrapper.emitted("update:attachments")).toBeUndefined()
    expect(wrapper.text()).not.toContain("Old draft failed")
    expect(send().disabled).toBe(false)
  } finally { wrapper.unmount() }
})

test("new-session composer picks, cancels, clears, and defaults the working directory", async () => {
  const home = {
    path: "/home/agent",
    parentPath: "/home",
    homePath: "/home/agent",
    roots: [{ name: "/", path: "/" }],
    directories: [
      { name: "code", path: "/home/agent/code", hidden: false },
      { name: "hidden", path: "/home/agent/hidden", hidden: true },
    ],
  }
  const code = {
    path: "/home/agent/code",
    parentPath: "/home/agent",
    homePath: "/home/agent",
    roots: [{ name: "/", path: "/" }],
    directories: [],
  }
  const browse = vi.spyOn(platformClient.filesystem, "listDirectories")
    .mockResolvedValueOnce(home)
    .mockResolvedValueOnce(code)
    .mockResolvedValueOnce(home)
  pinia = createPinia()
  const cwd = ref<string | undefined>()
  const location: WorkspaceLocation = {
    machine: { id: "local-daemon", name: "Host", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] },
    workspace: { id: workspaceId, name: "DeskFleet", directories: [{ path: "/repo" }, { path: "/repo/apps" }], sessions: [], terminals: [] },
  }
  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: {
      location,
      showTarget: true,
      context: "directory",
      cwd: cwd.value,
      "onUpdate:cwd": (value: string | undefined) => {
        cwd.value = value
        void wrapper.setProps({ cwd: value })
      },
    },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true, SessionPreparation: true } },
  })
  const page = new DOMWrapper(document.body)
  try {
    expect(wrapper.get("[data-composer-cwd]").text()).toContain("repo")
    expect(wrapper.find("[data-composer-cwd-clear]").exists()).toBe(false)

    await wrapper.get("[data-composer-cwd]").trigger("click")
    await flushPromises()
    expect(browse).toHaveBeenCalled()
    await page.get('button[data-path="/home/agent/code"]').trigger("click")
    await flushPromises()
    await page.findAll("button").find(button => button.text() === i18n.global.t("folderPicker.select"))!.trigger("click")
    await flushPromises()
    await vi.waitFor(() => expect(cwd.value).toBe("/home/agent/code"))
    expect(wrapper.get("[data-composer-cwd]").text()).toContain("code")
    expect(wrapper.find("[data-composer-cwd-clear]").exists()).toBe(true)

    await wrapper.get("[data-composer-cwd]").trigger("click")
    await flushPromises()
    await page.findAll("button").find(button => button.text() === i18n.global.t("catalog.cancel"))!.trigger("click")
    await flushPromises()
    expect(cwd.value).toBe("/home/agent/code")
    await vi.waitFor(() => expect(page.find('[role="dialog"]').exists()).toBe(false))

    await wrapper.get("[data-composer-cwd-clear]").trigger("click")
    await flushPromises()
    expect(cwd.value).toBeUndefined()
    expect(wrapper.get("[data-composer-cwd]").text()).toContain("repo")

    await wrapper.setProps({ context: "worktree" })
    await flushPromises()
    expect(wrapper.find("[data-composer-cwd]").exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

test("machine-scoped new chats offer Home as the default working directory", async () => {
  pinia = createPinia()
  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: {
      location: { machine: { id: "local-daemon", name: "Host", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] } },
      showTarget: true,
      context: "directory",
    },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })
  try {
    expect(wrapper.get("[data-composer-cwd]").text()).toContain(i18n.global.t("composer.workingDirectoryHome"))
    expect(wrapper.get("[data-composer-cwd]").attributes("title")).toBe(i18n.global.t("composer.workingDirectoryHomeHint"))
  } finally {
    wrapper.unmount()
  }
})

test.each(["draft", "session"] as const)("YOLO in a %s requires confirmation to enable and disables immediately", async (scope) => {
  pinia = createPinia()
  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: { location: scope === "session" ? yoloLocation : { machine: yoloLocation.machine } },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })
  const agents = useAgentSessionsStore(pinia)
  if (scope === "session") agents.sessions["yolo-session"] = { id: "yolo-session", title: "YOLO confirmation", provider: "codex", archiveState: "active", context: "directory", lifecycle: "ready", lastEventSeq: "0", createdAt: "", updatedAt: "" }
  const setYolo = vi.spyOn(agents, "setYolo").mockImplementation(async (id, value) => {
    if (agents.sessions[id]) agents.sessions[id] = { ...agents.sessions[id], yolo: value }
  })
  const enabled = () => scope === "session" ? !!agents.sessions["yolo-session"]?.yolo : agents.draftYolo
  const page = new DOMWrapper(document.body)
  const toggle = wrapper.get("[data-composer-yolo]")
  try {
    await toggle.trigger("click")
    await flushPromises()
    expect(enabled()).toBe(false)
    expect(setYolo).not.toHaveBeenCalled()
    expect(toggle.attributes("aria-pressed")).toBe("false")
    const dialog = page.get('[role="dialog"]')
    expect(dialog.text()).toContain(i18n.global.t("composer.yoloConfirmation.title"))
    expect(dialog.text()).toContain(i18n.global.t("composer.yoloConfirmation.description"))
    await dialog.findAll("button").find(button => button.text() === i18n.global.t("catalog.cancel"))!.trigger("click")
    await flushPromises()
    expect(page.find('[role="dialog"]').exists()).toBe(false)
    expect(enabled()).toBe(false)
    expect(setYolo).not.toHaveBeenCalled()

    await toggle.trigger("click")
    await flushPromises()
    await page.get('[role="dialog"]').findAll("button").find(button => button.text() === i18n.global.t("composer.yoloConfirmation.confirm"))!.trigger("click")
    await flushPromises()
    expect(enabled()).toBe(true)
    expect(toggle.attributes("aria-pressed")).toBe("true")
    expect(page.find('[role="dialog"]').exists()).toBe(false)
    if (scope === "session") expect(setYolo).toHaveBeenCalledExactlyOnceWith("yolo-session", true)
    else expect(setYolo).not.toHaveBeenCalled()

    await toggle.trigger("click")
    await flushPromises()
    expect(enabled()).toBe(false)
    expect(toggle.attributes("aria-pressed")).toBe("false")
    expect(page.find('[role="dialog"]').exists()).toBe(false)

    await toggle.trigger("click")
    await flushPromises()
    expect(enabled()).toBe(false)
    expect(page.find('[role="dialog"]').exists()).toBe(true)
  } finally {
    wrapper.unmount()
  }
})

test.each(["escape", "session change"])("YOLO confirmation is cancelled by %s", async (action) => {
  pinia = createPinia()
  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: { location: yoloLocation },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })
  const agents = useAgentSessionsStore(pinia)
  agents.sessions["yolo-session"] = { id: "yolo-session", title: "YOLO confirmation", provider: "codex", archiveState: "active", context: "directory", lifecycle: "ready", lastEventSeq: "0", createdAt: "", updatedAt: "" }
  const setYolo = vi.spyOn(agents, "setYolo")
  const page = new DOMWrapper(document.body)
  try {
    await wrapper.get("[data-composer-yolo]").trigger("click")
    await flushPromises()
    expect(page.find('[role="dialog"]').exists()).toBe(true)
    if (action === "escape") await page.get('[role="dialog"]').trigger("keydown", { key: "Escape" })
    else await wrapper.setProps({ location: { machine: yoloLocation.machine } })
    await flushPromises()
    expect(page.find('[role="dialog"]').exists()).toBe(false)
    expect(setYolo).not.toHaveBeenCalled()
    expect(agents.sessions["yolo-session"]?.yolo).toBeFalsy()
    expect(agents.draftYolo).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

test("composer folds long pasted text into an attachment chip, allows attachment-only drafts, and attaches machine files", async () => {
  vi.spyOn(platformClient.files!, "list").mockResolvedValue({
    path: "/repo",
    parentPath: "/",
    homePath: "/repo",
    roots: [{ name: "/", path: "/" }],
    entries: [
      { name: "README.md", path: "/repo/README.md", kind: "file", size: 128, modifiedAt: 1000 },
    ],
  })

  pinia = createPinia()
  const location: WorkspaceLocation = {
    machine: { id: "local-daemon", name: "Host", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] },
    workspace: { id: workspaceId, name: "DeskFleet", directories: [{ path: "/repo", git: undefined }], sessions: [], terminals: [] },
  }

  const modelValue = ref("")
  const attachments = ref<ComposerAttachment[]>([])
  const submitted = vi.fn()

  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: {
      location,
      modelValue: modelValue.value,
      "onUpdate:modelValue": (value: string) => {
        modelValue.value = value
        void wrapper.setProps({ modelValue: value })
      },
      attachments: attachments.value,
      "onUpdate:attachments": (value: ComposerAttachment[]) => {
        attachments.value = value
        void wrapper.setProps({ attachments: value })
      },
      onSubmit: () => submitted(),
    },
    global: {
      plugins: [pinia, router, i18n],
      stubs: { AgentConfigurationSelector: true },
    },
  })

  const page = new DOMWrapper(document.body)

  // Attach a machine file via the + menu.
  await wrapper.get("[data-composer-attach]").trigger("click")
  await flushPromises()
  await page.get("[data-attach-machine]").trigger("click")
  await flushPromises()
  await page.get('button[data-path="/repo/README.md"]').trigger("click")
  await page.get("[data-confirm-files]").trigger("click")
  await flushPromises()

  expect(attachments.value).toHaveLength(1)
  expect(attachments.value[0]?.kind).toBe("machine_file")
  expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeUndefined()

  // Paste 30 lines of text -> folds into a pasted_text attachment chip
  const longText = Array.from({ length: 30 }, (_, index) => `line ${index + 1}: diagnostic output`).join("\n")
  const textarea = wrapper.get("textarea")
  const pasteEvent = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(pasteEvent, "clipboardData", {
    value: {
      files: [],
      items: [],
      getData: (type: string) => (type === "text/plain" ? longText : ""),
    },
  })
  textarea.element.dispatchEvent(pasteEvent)
  await flushPromises()

  expect(attachments.value).toHaveLength(2)
  expect(attachments.value[1]?.kind).toBe("pasted_text")
  expect(wrapper.find('[data-attachment-kind="pasted_text"]').exists()).toBe(true)
  expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeUndefined()

  const pastedId = attachments.value[1]!.id
  const blocks = await buildPromptContent({
    draft: modelValue.value,
    attachments: attachments.value,
    sessionId: "30",
    target: { kind: "local" },
    filesApi: platformClient.files,
  })
  expect(blocks).toEqual([
    { type: "resource_link", uri: "file:///repo/README.md", name: "README.md", size: 128 },
    {
      type: "resource",
      resource: {
        uri: `deskfleet://pasted-text/${pastedId}.txt`,
        mimeType: "text/plain",
        text: longText,
      },
    },
  ])

  wrapper.unmount()

  // Render the resulting blocks in AgentContent and verify collapsible pasted text card
  const contentWrapper = mount(AgentContent, {
    props: { content: blocks },
    global: { plugins: [pinia, router, i18n] },
  })
  const card = contentWrapper.get("[data-pasted-resource]")
  expect(card.text()).toContain("30 lines")
  expect(card.get("button").attributes("aria-expanded")).toBe("false")
  expect(card.get("button").text()).toContain("Show all")
  await card.get("button").trigger("click")
  expect(card.get("button").attributes("aria-expanded")).toBe("true")
  expect(card.get("button").text()).toContain("Collapse")
  expect(card.get("pre").text()).toContain("line 30: diagnostic output")
})

test("image paste with a short URL caption still attaches the file", async () => {
  const uploadAttachment = vi.spyOn(platformClient.files!, "uploadAttachment").mockImplementation(async request => ({
    path: `/tmp/.drafts/${request.draftId}/${request.name}`,
    uri: `file:///tmp/.drafts/${request.draftId}/${request.name}`,
    name: request.name,
    size: request.data?.byteLength ?? 0,
  }))
  pinia = createPinia()
  const location: WorkspaceLocation = {
    machine: { id: "local-daemon", name: "Host", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] },
    workspace: { id: workspaceId, name: "DeskFleet", directories: [{ path: "/repo", git: undefined }], sessions: [], terminals: [] },
  }
  const attachments = ref<ComposerAttachment[]>([])
  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: {
      location,
      attachments: attachments.value,
      "onUpdate:attachments": (value: ComposerAttachment[]) => { attachments.value = value; void wrapper.setProps({ attachments: value }) },
    },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })
  try {
    await flushPromises()
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        files: [new File([new Uint8Array([137, 80, 78, 71])], "image.png", { type: "image/png" })],
        getData: (type: string) => (type === "text/plain" ? "https://example.invalid/image.png" : ""),
      },
    })
    wrapper.get("textarea").element.dispatchEvent(pasteEvent)
    await flushPromises()
    expect(uploadAttachment).toHaveBeenCalledOnce()
    expect(attachments.value).toHaveLength(1)
    expect(attachments.value[0]?.kind).toBe("local_file")
  } finally {
    wrapper.unmount()
    uploadAttachment.mockRestore()
  }
})

test("Excel-style paste prefers text/plain over a clipboard bitmap and unfolds a pasted_text chip", async () => {
  pinia = createPinia()
  const modelValue = ref("")
  const attachments = ref<ComposerAttachment[]>([])
  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: {
      location: yoloLocation,
      modelValue: modelValue.value,
      "onUpdate:modelValue": (value: string) => { modelValue.value = value; void wrapper.setProps({ modelValue: value }) },
      attachments: attachments.value,
      "onUpdate:attachments": (value: ComposerAttachment[]) => { attachments.value = value; void wrapper.setProps({ attachments: value }) },
    },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })
  try {
    await flushPromises()
    const longText = Array.from({ length: 30 }, (_, index) => `cell ${index + 1}`).join("\n")
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        files: [new File(["bitmap"], "sheet.png", { type: "image/png" })],
        getData: (type: string) => (type === "text/plain" ? longText : ""),
      },
    })
    wrapper.get("textarea").element.dispatchEvent(pasteEvent)
    await flushPromises()
    expect(attachments.value).toHaveLength(1)
    expect(attachments.value[0]?.kind).toBe("pasted_text")
    expect(attachments.value[0]).toMatchObject({ text: longText })

    await wrapper.get("[data-attachment-expand]").trigger("click")
    const payload = wrapper.get<HTMLTextAreaElement>("[data-attachment-payload-text]")
    expect(payload.element.tagName).toBe("TEXTAREA")
    await payload.setValue(`${longText}\nedited`)
    expect(attachments.value[0]).toMatchObject({ text: `${longText}\nedited` })

    await wrapper.get("[data-attachment-unfold]").trigger("click")
    await flushPromises()
    expect(attachments.value).toHaveLength(0)
    expect(modelValue.value).toContain("cell 1")
  } finally {
    wrapper.unmount()
  }
})

test("single-cell spreadsheet paste inserts short text instead of the clipboard bitmap", async () => {
  const uploadAttachment = vi.spyOn(platformClient.files!, "uploadAttachment")
  pinia = createPinia()
  const modelValue = ref("")
  const attachments = ref<ComposerAttachment[]>([])
  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: {
      location: yoloLocation,
      modelValue: modelValue.value,
      "onUpdate:modelValue": (value: string) => { modelValue.value = value; void wrapper.setProps({ modelValue: value }) },
      attachments: attachments.value,
      "onUpdate:attachments": (value: ComposerAttachment[]) => { attachments.value = value; void wrapper.setProps({ attachments: value }) },
    },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })
  try {
    await flushPromises()
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        files: [new File(["bitmap"], "sheet.png", { type: "image/png" })],
        getData: (type: string) => {
          if (type === "text/plain") return "42"
          if (type === "text/html") return "<table><tr><td>42</td></tr></table>"
          return ""
        },
      },
    })
    wrapper.get("textarea").element.dispatchEvent(pasteEvent)
    await flushPromises()
    expect(pasteEvent.defaultPrevented).toBe(true)
    expect(uploadAttachment).not.toHaveBeenCalled()
    expect(attachments.value).toHaveLength(0)
    expect(modelValue.value).toBe("42")
  } finally {
    wrapper.unmount()
    uploadAttachment.mockRestore()
  }
})

test("image paste with a short non-URL caption still attaches the file", async () => {
  const uploadAttachment = vi.spyOn(platformClient.files!, "uploadAttachment").mockImplementation(async request => ({
    path: `/tmp/.drafts/${request.draftId}/${request.name}`,
    uri: `file:///tmp/.drafts/${request.draftId}/${request.name}`,
    name: request.name,
    size: request.data?.byteLength ?? 0,
  }))
  pinia = createPinia()
  const attachments = ref<ComposerAttachment[]>([])
  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: {
      location: yoloLocation,
      attachments: attachments.value,
      "onUpdate:attachments": (value: ComposerAttachment[]) => { attachments.value = value; void wrapper.setProps({ attachments: value }) },
    },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })
  try {
    await flushPromises()
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        files: [new File([new Uint8Array([137, 80, 78, 71])], "vacation.png", { type: "image/png" })],
        getData: (type: string) => (type === "text/plain" ? "Beach sunset" : ""),
      },
    })
    wrapper.get("textarea").element.dispatchEvent(pasteEvent)
    await flushPromises()
    expect(uploadAttachment).toHaveBeenCalledOnce()
    expect(attachments.value).toHaveLength(1)
    expect(attachments.value[0]?.kind).toBe("local_file")
  } finally {
    wrapper.unmount()
    uploadAttachment.mockRestore()
  }
})

test("dropping a local file starts uploading immediately, renders a circular progress bar, blocks submission until complete, and reuses the staged URI", async () => {
  let reportProgress!: (transferredBytes: number, totalBytes: number) => void
  let finishUpload!: (result: { path: string; uri: string; name: string; size: number }) => void
  const uploadAttachment = vi.spyOn(platformClient.files!, "uploadAttachment").mockImplementation((_request, options) => {
    reportProgress = (transferredBytes, totalBytes) => options?.onProgress?.({ transferredBytes, totalBytes })
    return new Promise(resolve => { finishUpload = resolve })
  })

  pinia = createPinia()
  const location: WorkspaceLocation = {
    machine: { id: "local-daemon", name: "Host", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] },
    workspace: { id: workspaceId, name: "DeskFleet", directories: [{ path: "/repo", git: undefined }], sessions: [], terminals: [] },
  }
  const modelValue = ref("Trim this clip")
  const attachments = ref<ComposerAttachment[]>([])
  const submitted = vi.fn()

  const wrapper = mount(SessionComposer, {
    attachTo: document.body,
    props: {
      location,
      modelValue: modelValue.value,
      "onUpdate:modelValue": (value: string) => {
        modelValue.value = value
        void wrapper.setProps({ modelValue: value })
      },
      attachments: attachments.value,
      "onUpdate:attachments": (value: ComposerAttachment[]) => {
        attachments.value = value
        void wrapper.setProps({ attachments: value })
      },
      onSubmit: () => submitted(),
    },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })

  try {
    await flushPromises()
    const transfer = new DataTransfer()
    const payload = new Uint8Array(100).fill(7)
    transfer.items.add(new File([payload], "clip.mp4", { type: "video/mp4" }))
    Object.defineProperty(transfer, "types", { value: ["Files"] })
    wrapper.get("textarea").element.dispatchEvent(dragEvent("drop", transfer))
    await flushPromises()
    await vi.waitFor(() => expect(uploadAttachment).toHaveBeenCalledOnce())

    const request = uploadAttachment.mock.calls[0]![0]
    expect(request).toMatchObject({
      target: { kind: "local" },
      draftId: attachments.value[0]?.id,
      name: "clip.mp4",
    })
    expect(request.sessionId).toBeUndefined()

    const progress = wrapper.get("[data-attachment-progress]")
    expect(progress.attributes("role")).toBe("progressbar")
    expect(progress.attributes("aria-valuenow")).toBe("0")
    expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeDefined()

    // Submission via click or Enter is blocked while upload is still in progress
    await wrapper.get('[aria-label="Send"]').trigger("click")
    await wrapper.get("textarea").trigger("keydown", { key: "Enter" })
    await flushPromises()
    expect(submitted).not.toHaveBeenCalled()

    reportProgress(45, 100)
    await flushPromises()
    expect(wrapper.get("[data-attachment-progress]").attributes("aria-valuenow")).toBe("45")

    finishUpload({
      path: `/tmp/.drafts/${request.draftId}/clip.mp4`,
      uri: `file:///tmp/.drafts/${request.draftId}/clip.mp4`,
      name: "clip.mp4",
      size: 100,
    })
    await flushPromises()

    expect(wrapper.find("[data-attachment-progress]").exists()).toBe(false)
    expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeUndefined()

    await wrapper.get('[aria-label="Send"]').trigger("click")
    expect(submitted).toHaveBeenCalledOnce()

    const blocks = await buildPromptContent({
      draft: modelValue.value,
      attachments: attachments.value,
      sessionId: "30",
      target: { kind: "local" },
      filesApi: platformClient.files,
    })
    expect(uploadAttachment).toHaveBeenCalledOnce()
    expect(blocks).toEqual([
      { type: "resource_link", uri: `file:///tmp/.drafts/${request.draftId}/clip.mp4`, name: "clip.mp4", mimeType: "video/mp4", size: 100 },
      { type: "text", text: "Trim this clip" },
    ])
  } finally {
    wrapper.unmount()
  }
})

test("removing an uploading attachment aborts the upload and retrying a failed upload unblocks submission", async () => {
  let activeSignal: AbortSignal | undefined
  let rejectFirst!: (error: Error) => void
  let attempt = 0
  vi.spyOn(platformClient.files!, "uploadAttachment").mockImplementation((request, options) => {
    attempt += 1
    activeSignal = options?.signal
    if (attempt === 1) {
      return new Promise((_, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new DOMException("Upload cancelled", "AbortError")), { once: true })
      })
    }
    if (attempt === 2) {
      return new Promise((_, reject) => { rejectFirst = reject })
    }
    return Promise.resolve({
      path: `/tmp/.drafts/${request.draftId}/${request.name}`,
      uri: `file:///tmp/.drafts/${request.draftId}/${request.name}`,
      name: request.name,
      size: request.data?.byteLength ?? 0,
    })
  })

  pinia = createPinia()
  const location: WorkspaceLocation = {
    machine: { id: "local-daemon", name: "Host", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] },
    workspace: { id: workspaceId, name: "DeskFleet", directories: [{ path: "/repo", git: undefined }], sessions: [], terminals: [] },
  }
  const attachments = ref<ComposerAttachment[]>([])
  const wrapper = mount(SessionComposer, {
    props: {
      location,
      modelValue: "Edit video",
      attachments: attachments.value,
      "onUpdate:attachments": (value: ComposerAttachment[]) => {
        attachments.value = value
        void wrapper.setProps({ attachments: value })
      },
    },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })

  try {
    await flushPromises()
    const dropFile = async (name: string) => {
      const transfer = new DataTransfer()
      transfer.items.add(new File(["video-bytes"], name, { type: "video/mp4" }))
      Object.defineProperty(transfer, "types", { value: ["Files"] })
      wrapper.get("textarea").element.dispatchEvent(dragEvent("drop", transfer))
      await flushPromises()
    }

    await dropFile("first.mp4")
    await vi.waitFor(() => expect(activeSignal).toBeDefined())
    const firstSignal = activeSignal!
    expect(firstSignal.aborted).toBe(false)
    await wrapper.get(`[aria-label="${i18n.global.t("composer.removeAttachment", { name: "first.mp4" })}"]`).trigger("click")
    await flushPromises()
    expect(firstSignal.aborted).toBe(true)
    expect(attachments.value).toHaveLength(0)

    await dropFile("second.mp4")
    await vi.waitFor(() => expect(attempt).toBe(2))
    rejectFirst(new Error("Mux send interrupted"))
    await flushPromises()

    expect(wrapper.find("[data-attachment-retry]").exists()).toBe(true)
    expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeDefined()

    await wrapper.get("[data-attachment-retry]").trigger("click")
    await flushPromises()

    expect(attempt).toBe(3)
    expect(wrapper.find("[data-attachment-retry]").exists()).toBe(false)
    expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeUndefined()
  } finally {
    wrapper.unmount()
  }
})

test("soft-keyboard composers let Enter insert a newline and submit with Cmd/Ctrl+Enter", async () => {
  pinia = createPinia()
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("pointer: coarse"), media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }))
  const wrapper = mount(SessionComposer, {
    props: { location: yoloLocation, modelValue: "First line" },
    global: {
      plugins: [pinia, router, i18n],
      provide: { [platformClientKey as symbol]: { ...getClient(), platform: "web", mobile: true } },
      stubs: { AgentConfigurationSelector: true },
    },
  })
  try {
    await flushPromises()
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    wrapper.get("textarea").element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(wrapper.emitted("submit")).toBeUndefined()

    const chord = new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true })
    wrapper.get("textarea").element.dispatchEvent(chord)
    expect(chord.defaultPrevented).toBe(true)
    expect(wrapper.emitted("submit")).toEqual([["backlog"]])
  } finally {
    wrapper.unmount()
    vi.unstubAllGlobals()
  }
})

test("native mobile hosts keep Enter as a newline and submit with Cmd/Ctrl+Enter", async () => {
  pinia = createPinia()
  const wrapper = mount(SessionComposer, {
    props: { location: yoloLocation, modelValue: "First line" },
    global: {
      plugins: [pinia, router, i18n],
      provide: { [platformClientKey as symbol]: { ...getClient(), platform: "web", mobile: true } },
      stubs: { AgentConfigurationSelector: true },
    },
  })
  try {
    await flushPromises()
    await wrapper.get("textarea").trigger("keydown", { key: "Enter" })
    expect(wrapper.emitted("submit")).toBeUndefined()
    await wrapper.get("textarea").trigger("keydown", { key: "Enter", ctrlKey: true })
    expect(wrapper.emitted("submit")).toEqual([["backlog"]])
  } finally {
    wrapper.unmount()
  }
})

test("renders machine connection states on the bottom context bar and toggles error details on click", async () => {
  pinia = createPinia()
  const location: WorkspaceLocation = {
    machine: { id: "local-daemon", name: "Studio Mac", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] },
    workspace: { id: workspaceId, name: "DeskFleet", directories: [{ path: "/repo", git: undefined }], sessions: [], terminals: [] },
  }
  const wrapper = mount(SessionComposer, {
    props: { location, connectionStatus: "connected" },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })
  try {
    expect(wrapper.get("[data-composer-machine-status]").attributes("data-composer-machine-status")).toBe("connected")
    expect(wrapper.get("[data-composer-machine-status]").element.tagName).toBe("SPAN")

    await wrapper.setProps({ connectionStatus: "connecting" })
    expect(wrapper.get("[data-composer-machine-status]").attributes("data-composer-machine-status")).toBe("connecting")
    expect(wrapper.get("[data-composer-machine-status] svg").classes()).toContain("animate-spin")

    await wrapper.setProps({ connectionStatus: "offline" })
    expect(wrapper.get("[data-composer-machine-status]").attributes("data-composer-machine-status")).toBe("offline")
    expect(wrapper.get("[data-composer-machine-status]").attributes("title")).toBe(i18n.global.t("machine.offline"))
    expect(wrapper.get("[data-composer-machine-status] svg").classes()).toContain("text-ui-warning")

    await wrapper.setProps({
      location: { ...location, machine: { ...location.machine, online: false, lastSeen: "2026-10-28T09:15:00Z" } },
      connectionStatus: "offline",
    })
    expect(wrapper.get("[data-composer-machine-status]").attributes("title")).toContain("Last seen")

    await wrapper.setProps({ connectionStatus: "error", connectionErrorOpen: false })
    const button = wrapper.get('button[data-composer-machine-status="error"]')
    expect(button.attributes("aria-expanded")).toBe("false")
    expect(button.get("svg").classes()).toContain("text-ui-danger")
    await button.trigger("click")
    expect(wrapper.emitted("toggleConnectionError")).toHaveLength(1)

    await wrapper.setProps({ connectionErrorOpen: true })
    expect(wrapper.get('button[data-composer-machine-status="error"]').attributes("aria-expanded")).toBe("true")
  } finally {
    wrapper.unmount()
  }
})

test("pasting an image uploads it as a session attachment resource_link with thumbnail preview instead of inline base64", async () => {
  const uploadAttachment = vi.spyOn(platformClient.files!, "uploadAttachment").mockImplementation(async request => ({
    path: `/tmp/.drafts/${request.draftId}/${request.name}`,
    uri: `file:///tmp/.drafts/${request.draftId}/${request.name}`,
    name: request.name,
    size: request.data?.byteLength ?? 0,
  }))

  pinia = createPinia()
  const location: WorkspaceLocation = {
    machine: { id: "local-daemon", name: "Host", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] },
    workspace: { id: workspaceId, name: "DeskFleet", directories: [{ path: "/repo", git: undefined }], sessions: [], terminals: [] },
  }
  const attachments = ref<ComposerAttachment[]>([])
  const wrapper = mount(SessionComposer, {
    props: {
      location,
      modelValue: "Check this screenshot",
      attachments: attachments.value,
      "onUpdate:attachments": (value: ComposerAttachment[]) => {
        attachments.value = value
        void wrapper.setProps({ attachments: value })
      },
    },
    global: { plugins: [pinia, router, i18n], stubs: { AgentConfigurationSelector: true } },
  })

  try {
    await flushPromises()
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { files: [new File([pngBytes], "screenshot.png", { type: "image/png" })], getData: () => "" },
    })
    wrapper.get("textarea").element.dispatchEvent(pasteEvent)
    await flushPromises()
    await vi.waitFor(() => expect(uploadAttachment).toHaveBeenCalledOnce())
    await flushPromises()

    expect(attachments.value).toHaveLength(1)
    expect(attachments.value[0]?.kind).toBe("local_file")
    expect(wrapper.get("[data-attachment-kind=local_file] img").attributes("src")).toMatch(/^blob:/u)

    const blocks = await buildPromptContent({
      draft: "Check this screenshot",
      attachments: attachments.value,
      sessionId: "30",
      target: { kind: "local" },
      filesApi: platformClient.files,
    })
    expect(blocks).toEqual([
      {
        type: "resource_link",
        uri: `file:///tmp/.drafts/${attachments.value[0]!.id}/screenshot.png`,
        name: "screenshot.png",
        mimeType: "image/png",
        size: pngBytes.byteLength,
      },
      { type: "text", text: "Check this screenshot" },
    ])
  } finally {
    wrapper.unmount()
  }
})
