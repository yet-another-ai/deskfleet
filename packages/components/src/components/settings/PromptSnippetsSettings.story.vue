<script setup lang="ts">
import { defineComponent, h, provide, ref } from "vue"
import { accountSessionKey, type AccountSession } from "../../composables/useAccountSession.ts"
import { promptSnippetsStoreKey, usePromptSnippetsStore, type PromptSnippet } from "../../stores/prompt-snippets.ts"
import PromptSnippetsSettings from "./PromptSnippetsSettings.vue"

const snippets: PromptSnippet[] = [
  { id: "release", command: "release", description: "Prepare release notes", content: "Draft release notes from the merged changes, grouped by user impact." },
  { id: "summary", command: "summary", description: "Summarize meeting notes", content: "Summarize key decisions, action items, and open questions from these meeting notes." },
  { id: "handoff", command: "handoff", description: "Write a handoff note", content: "Summarize the current state for the next teammate:\n\n- What changed\n- What remains\n- Risks" },
]

const PromptSnippetsHost = defineComponent({
  name: "PromptSnippetsHost",
  props: {
    empty: { type: Boolean, default: false },
    conflict: { type: Boolean, default: false },
  },
  setup(props) {
    const store = usePromptSnippetsStore()
    store.snippets = props.empty ? [] : snippets.map(item => ({ ...item }))
    store.syncState = props.conflict ? "conflict" : "synced"
    store.conflicts = props.conflict
      ? [{
          id: "summary",
          local: { ...snippets[1]! },
          remote: {
            id: "summary",
            command: "summary",
            description: "Summarize meeting notes (updated on laptop)",
            content: "List the main decisions, owners, and due dates from today's meeting in bullet points.",
          },
        }]
      : []
    provide(promptSnippetsStoreKey, store)
    provide(accountSessionKey, {
      ready: ref(false),
      account: ref({
        serverUrl: "https://fleet.deskfleet.dev",
        siteAdmin: false,
        user: { id: "user-1", name: "Ada", email: "ada@deskfleet.dev" },
      }),
      central: { onEvent: () => () => {} },
    } as unknown as AccountSession)
    return () => h("div", { class: "mx-auto max-w-3xl" }, [h(PromptSnippetsSettings)])
  },
})
</script>

<template>
  <Story title="Features/Settings/PromptSnippetsSettings" auto-props-disabled>
    <Variant title="With Snippets">
      <PromptSnippetsHost />
    </Variant>
    <Variant title="Empty">
      <PromptSnippetsHost empty />
    </Variant>
    <Variant title="Conflicting Changes">
      <PromptSnippetsHost conflict />
    </Variant>
  </Story>
</template>
