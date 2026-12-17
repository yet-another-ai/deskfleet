import { flushPromises, mount } from "@vue/test-utils"
import { computed, reactive, ref } from "vue"
import { expect, test, vi } from "vitest"
import { printingConversationKey } from "../../composables/useConversationViewport.ts"
import { sessionSearchKey } from "../../composables/useSessionSearch.ts"
import { i18n } from "../../i18n/index.ts"
import { conversationEntryIdKey } from "../../services/preview.ts"
import { conversationReadingKey, createConversationReading } from "../../stores/conversation-reading.ts"
import AgentToolDetails from "./AgentToolDetails.vue"

test("oversized output pages by complete characters, retaining expansion across virtual remounts and revealing search hits", async () => {
  const rawOutput = "a".repeat(32767) + "🌿" + "b".repeat(42000) + "last line"
  const writeText = vi.fn(async (_text: string) => {}).mockRejectedValueOnce(new Error("Denied"))
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  const reading = reactive(createConversationReading())
  const activeMatch = ref<{ entryId: string }>()
  const mountDetails = () => mount(AgentToolDetails, {
    props: { tool: { toolCallId: "1", title: "Read file", rawOutput } },
    global: { plugins: [i18n], provide: {
      [printingConversationKey as symbol]: ref(false),
      [conversationReadingKey as symbol]: () => reading,
      [conversationEntryIdKey as symbol]: computed(() => "tool-1"),
      [sessionSearchKey as symbol]: { activeMatch },
    } },
  })
  let view = mountDetails()
  try {
    await flushPromises()
    expect(view.get("pre").text()).toBe("a".repeat(32767))
    await view.get("button[aria-live]").trigger("click")
    await flushPromises()
    expect(view.find("[role=alert]").exists()).toBe(true)
    await view.get("button[aria-live]").trigger("click")
    await flushPromises()
    expect(view.find("[role=alert]").exists()).toBe(false)
    expect(writeText).toHaveBeenCalledWith(rawOutput)
    await view.get("button[aria-controls]").trigger("click")
    view.unmount()
    view = mountDetails()
    expect(view.get("pre").text()).toContain("🌿")
    activeMatch.value = { entryId: "tool-2" }
    await flushPromises()
    expect(view.get("pre").text()).not.toContain("last line")
    activeMatch.value = { entryId: "tool-1" }
    await flushPromises()
    expect(view.get("pre").text()).toBe(rawOutput)
    expect(view.find("button[aria-controls]").exists()).toBe(false)
  } finally {
    view.unmount()
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard)
    else Reflect.deleteProperty(navigator, "clipboard")
  }
})
