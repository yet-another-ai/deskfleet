import { client } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, setActivePinia } from "pinia"
import { computed } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import type { FilesApi } from "@deskfleet/client/files"
import type { AgentInput } from "@deskfleet/protocol/agent"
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

test("keeps non-document resources in the pasted-text card", async () => {
  render([{ type: "resource", resource: { uri: "deskfleet://pasted-text/1.txt", mimeType: "text/plain", text: "plain log line" } }])
  await flushPromises()

  expect(wrapper!.get("[data-pasted-resource]").text()).toContain("Pasted text")
  expect(wrapper!.find("[data-markdown-preview]").exists()).toBe(false)
})
