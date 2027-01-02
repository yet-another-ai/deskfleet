import { client } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, setActivePinia } from "pinia"
import { computed } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import type { FilesApi } from "@deskfleet/client/files"
import type { AgentInput } from "@deskfleet/protocol/agent"
import { historyContentPage } from "@deskfleet/protocol/agent-history-content"
import { agentEvent, agentInput, agentSnapshot } from "../../test/agent.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { projectConversation } from "../../services/agent-conversation.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { agentResourceContextKey, type AgentResourceContext } from "../../services/agent-resources.ts"
import AgentContent from "./AgentContent.vue"

let wrapper: VueWrapper | undefined
const originalFiles = client.files

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  client.files = originalFiles
  vi.restoreAllMocks()
})

function render(content: AgentInput["content"], files: Partial<FilesApi> = {}): void {
  setActivePinia(createPinia())
  client.files = files as FilesApi
  wrapper = mount(AgentContent, {
    props: { content },
    global: {
      plugins: [i18n, router],
      provide: {
        [agentResourceContextKey as symbol]: computed<AgentResourceContext>(() => ({ target: { kind: "machine", machineId: "42", teamId: "7" }, sessionId: "12" })),
      },
    },
  })
}

test("oversized input pages replace the one visible body and retry failed reads in place", async () => {
  const input = agentInput({ state: "delivered", content: [{ type: "text", text: "a".repeat(70_000) }] })
  const event = historyContentPage(agentEvent(7, "input", input))
  const entry = projectConversation([event], { ...agentSnapshot(), inputs: [input] })[0]
  if (entry?.kind !== "input") throw new Error("Missing projected input")
  render(entry.input.content)
  const store = useAgentSessionsStore()
  const load = vi.spyOn(store, "readHistoryPart").mockRejectedValueOnce(new Error("offline")).mockResolvedValue("second part")
  const [back, next] = wrapper!.findAll("button")
  const body = () => wrapper!.get("[data-reading-surface]").text()
  expect(body()).toHaveLength(32 * 1024)
  expect(load).not.toHaveBeenCalled()
  await next!.trigger("click")
  await flushPromises()
  expect(wrapper!.get("[role=alert]").text()).toBe("offline")
  await next!.trigger("click")
  await flushPromises()
  expect(load).toHaveBeenLastCalledWith("30", "7", 1)
  expect(body()).toBe("second part")
  await back!.trigger("click")
  expect(body()).toHaveLength(32 * 1024)
  expect(load).toHaveBeenCalledTimes(2)
})

test("renders an embedded Markdown resource as an inline document with a source lens", async () => {
  const readResource = vi.fn()
  render([{ type: "resource", resource: { uri: "file:///work/docs/plan.md", mimeType: "text/markdown", text: "# Plan\n\nShip it.\n" } }], { readResource })
  await vi.waitFor(() => expect(wrapper!.text()).toContain("Ship it."))
  expect(wrapper!.find("[data-markdown-preview]").exists()).toBe(true)

  expect(readResource).not.toHaveBeenCalled()
  expect(wrapper!.get('[data-preview-action="preview-markdown"]').attributes("aria-pressed")).toBe("true")
  expect(wrapper!.find("[data-pasted-resource]").exists()).toBe(false)

  await wrapper!.get('[data-preview-action="source"]').trigger("click")
  await flushPromises()
  expect(wrapper!.get("pre code").element.textContent).toBe("# Plan\n\nShip it.\n")
})

test("loads a linked Markdown file inline instead of showing only a resource link", async () => {
  const readResource = vi.fn().mockResolvedValue({
    name: "release.md",
    mimeType: "text/markdown",
    canOpen: true,
    data: new TextEncoder().encode("# Release\n\nNotes\n"),
  })
  render([{ type: "resource_link", uri: "file:///work/release.md", name: "release.md", mimeType: "text/markdown" }], { readResource })
  await vi.waitFor(() => expect(wrapper!.find("[data-markdown-preview]").exists()).toBe(true))

  expect(readResource).toHaveBeenCalledWith(expect.objectContaining({ uri: "file:///work/release.md", sessionId: "12" }))
  expect(wrapper!.get("[data-markdown-preview]").text()).toContain("Release")
  expect(wrapper!.find("[data-resource-link]").exists()).toBe(false)
})

test("a video link with a display title releases a late stream after leaving the conversation", async () => {
  const uri = "file:///work/demo.mp4"
  const media = { id: "late", url: "/media/late", name: "demo.mp4", mimeType: "video/mp4" }
  const pending = Promise.withResolvers<typeof media>()
  const openMedia = vi.fn(() => pending.promise), releaseMedia = vi.fn().mockResolvedValue(undefined), readResource = vi.fn()
  render([{ type: "resource_link", uri, name: "Demo recording" }], { openMedia, releaseMedia, readResource })
  expect(openMedia).toHaveBeenCalledExactlyOnceWith({ target: { kind: "machine", machineId: "42", teamId: "7" }, sessionId: "12", uri })
  await wrapper!.setProps({ content: [] })
  pending.resolve(media)
  await flushPromises()
  expect(releaseMedia).toHaveBeenCalledExactlyOnceWith(media.id)
  expect(readResource).not.toHaveBeenCalled()
})

test("keeps non-document resources in the pasted-text card", async () => {
  render([{ type: "resource", resource: { uri: "deskfleet://pasted-text/1.txt", mimeType: "text/plain", text: "plain log line" } }])
  await flushPromises()

  expect(wrapper!.get("[data-pasted-resource]").text()).toContain("Pasted text")
  expect(wrapper!.find("[data-markdown-preview]").exists()).toBe(false)
})
