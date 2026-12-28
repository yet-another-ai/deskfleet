import { flushPromises, mount } from "@vue/test-utils"
import { computed, reactive, ref } from "vue"
import { expect, test } from "vitest"
import { textPageSize } from "../../../composables/useConversationText.ts"
import { printingConversationKey } from "../../../composables/useConversationViewport.ts"
import { sessionSearchKey } from "../../../composables/useSessionSearch.ts"
import { i18n } from "../../../i18n/index.ts"
import { conversationEntryIdKey } from "../../../services/preview.ts"
import { conversationReadingKey, createConversationReading } from "../../../stores/conversation-reading.ts"
import MarkdownCodeBlock from "./MarkdownCodeBlock.vue"
import MarkdownCodeTokens from "./MarkdownCodeTokens.vue"

test("completed fences keep literal text, line breaks and both highlight themes on updates", async () => {
  const node = { language: "typescript", code: 'const markup = "<img>";\n\nconst a = 1;\n', loading: false }
  const view = mount(MarkdownCodeBlock, { props: { node }, global: { plugins: [i18n] } })
  try {
    expect(view.findAll("pre code br")).toHaveLength(2)
    expect(view.get("pre code").text()).toContain('"<img>"')
    expect(view.find("img").exists()).toBe(false)
    expect(view.get("pre code span[style*='--shiki-light']").attributes("style")).toContain("--shiki-dark")
    await view.setProps({ node: { ...node, code: "const replaced = 2;" } })
    expect(view.get("pre code").text()).toBe("const replaced = 2;")
  } finally { view.unmount() }
})

test("streamed code retains completed chunks and updates the highlighted tail and copy text", async () => {
  let code = 'const value = "hello";\n'.repeat(200)
  const view = mount(MarkdownCodeBlock, { props: { node: { language: "typescript", code } }, global: { plugins: [i18n] } })
  try {
    await flushPromises()
    const firstChunk = view.findComponent(MarkdownCodeTokens)
    const tokens = firstChunk.props("tokens")
    const firstElement = firstChunk.element
    for (const delta of ["const next", " = ", '"world";', "\n", "// done\n"]) {
      code += delta
      await view.setProps({ node: { language: "typescript", code } })
      await flushPromises()
      expect(view.get("pre code").element.textContent?.replace(/\n/g, "")).toBe(code.replace(/\n/g, ""))
      expect(view.findAll("pre code br")).toHaveLength((code.replace(/\n$/u, "").match(/\n/g) ?? []).length)
      expect(view.get("button").attributes("data-code-copy")).toBe(code.replace(/\n$/u, ""))
      expect(view.findComponent(MarkdownCodeTokens).props("tokens")).toBe(tokens)
      expect(view.findComponent(MarkdownCodeTokens).element).toBe(firstElement)
    }
  } finally {
    view.unmount()
  }
})

test("Show more restores highlighting only for revealed code and Collapse returns to a plain first page", async () => {
  const line = "// " + "x".repeat(1020) + "\n"
  let code = "const start = 1;\n" + line.repeat(66) + "const end = 2;"
  const reading = reactive(createConversationReading())
  const printing = ref(false)
  const activeMatch = ref<{ entryId: string }>()
  const render = () => mount(MarkdownCodeBlock, {
    props: { node: { language: "typescript", code } },
    global: { plugins: [i18n], provide: {
      [printingConversationKey as symbol]: printing,
      [sessionSearchKey as symbol]: { activeMatch },
      [conversationEntryIdKey as symbol]: computed(() => "answer"),
      [conversationReadingKey as symbol]: () => reading,
    } },
  })
  let view = render()
  const expectPage = (pages: number) => {
    const block = view.get("pre code").element.cloneNode(true) as Element
    for (const br of block.querySelectorAll("br")) br.replaceWith("\n")
    expect(block.textContent).toBe(code.slice(0, pages * textPageSize))
    expect(view.get("[data-code-copy]").attributes("data-code-copy")).toBe(code)
    expect(view.find("pre code .shiki-stream-stable span").exists()).toBe(pages > 1)
    if (pages === 1) expect(view.findComponent(MarkdownCodeTokens).exists()).toBe(false)
  }
  const toggle = async () => {
    await view.get("button[aria-controls]").trigger("click")
    await flushPromises()
  }
  try {
    await flushPromises()
    expectPage(1)
    await toggle()
    expectPage(2)
    view.unmount()
    view = render()
    await flushPromises()
    expectPage(2)
    code += "\n// streamed tail"
    await view.setProps({ node: { language: "typescript", code } })
    await flushPromises()
    expectPage(2)
    activeMatch.value = { entryId: "answer" }
    await flushPromises()
    expect(view.get("pre code").element.textContent).toBe(code)
    expect(view.findComponent(MarkdownCodeTokens).exists()).toBe(false)
    activeMatch.value = undefined
    await flushPromises()
    expectPage(2)
    await toggle()
    expectPage(3)
    await toggle()
    expectPage(1)
    printing.value = true
    await flushPromises()
    expect(view.get("pre code").element.textContent).toBe(code)
    expect(view.findComponent(MarkdownCodeTokens).exists()).toBe(false)
  } finally { view.unmount() }
})

test("replaces chunks when code is rewritten, cleared, or its language changes", async () => {
  const view = mount(MarkdownCodeBlock, { props: { node: { language: "typescript", code: "const previous = 1;\n".repeat(100) } }, global: { plugins: [i18n] } })
  try {
    await flushPromises()
    for (const node of [
      { language: "typescript", code: "const replacement = 2;\n" },
      { language: "python", code: "print('new')" },
      { language: "unknown", code: "plain text" },
      { language: "typescript", code: "" },
      { language: "typescript", code: "const final = 3;" },
    ]) {
      await view.setProps({ node })
      await flushPromises()
      expect(view.get("pre code").element.textContent).toBe(node.code.replace(/\n$/u, ""))
    }
  } finally {
    view.unmount()
  }
})
