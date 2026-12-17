import { mount } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { expect, test } from "vitest"
import { i18n } from "../i18n/index.ts"
import AgentToolCall from "../components/session/AgentToolCall.vue"
import { conversationReadingKey, rememberRowHeight, useConversationReadingStore } from "./conversation-reading.ts"

test("remeasuring a row preserves the other estimates and their insertion order", () => {
  const pinia = createPinia()
  try {
    const reading = useConversationReadingStore(pinia)
    const heights = reading.session("a").rowHeights
    for (let i = 0; i < 512; i++) rememberRowHeight(heights, String(i), 50)
    rememberRowHeight(heights, "0", 120)
    expect(heights.get("0")).toBe(120)
    expect(heights.size).toBe(512)
    rememberRowHeight(heights, "512", 200)
    expect(heights.size).toBe(512)
    expect(heights.has("0")).toBe(false)
    expect(heights.get("1")).toBe(50)
    expect(reading.session("b").rowHeights.size).toBe(0)
  } finally { disposePinia(pinia) }
})

test("tool disclosure choices survive unmounts and remain isolated by Session and journal entry", async () => {
  const pinia = createPinia()
  setActivePinia(pinia)
  const reading = useConversationReadingStore()
  const mountTool = (sessionId: string, disclosureId = "entry-1") => mount(AgentToolCall, {
    props: { disclosureId, tool: { toolCallId: "reused-provider-id", title: "Read file", rawInput: { path: "test.ts" } } },
    global: { plugins: [pinia, i18n], provide: { [conversationReadingKey as symbol]: () => reading.session(sessionId) } },
  })
  let wrapper = mountTool("a")
  try {
    expect(wrapper.get("button").attributes("aria-expanded")).toBe("false")
    await wrapper.get("button").trigger("click")
    expect(wrapper.get("button").attributes("aria-expanded")).toBe("true")
    wrapper.unmount()
    wrapper = mountTool("b")
    expect(wrapper.get("button").attributes("aria-expanded")).toBe("false")
    wrapper.unmount()
    wrapper = mountTool("a")
    expect(wrapper.get("button").attributes("aria-expanded")).toBe("true")
    wrapper.unmount()
    wrapper = mountTool("a", "entry-2")
    expect(wrapper.get("button").attributes("aria-expanded")).toBe("false")
  } finally { wrapper.unmount(); disposePinia(pinia) }
})
