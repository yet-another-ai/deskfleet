<script setup lang="ts">
import { defineComponent, h } from "vue"
import { usePromptSnippetsStore, type PromptSnippet } from "../../stores/prompt-snippets.ts"
import PromptSnippetsSettings from "./PromptSnippetsSettings.vue"

const snippets: PromptSnippet[] = [
  { id: "release", command: "release", description: "Prepare release notes", content: "Draft release notes from the merged changes, grouped by user impact." },
  { id: "review", command: "review", description: "Review a diff", content: "Review the pending changes for regressions, missing tests, and unclear names." },
  { id: "handoff", command: "handoff", description: "Write a handoff note", content: "Summarize the current state for the next teammate:\n\n- What changed\n- What remains\n- Risks" },
]

const PromptSnippetsHost = defineComponent({
  name: "PromptSnippetsHost",
  props: {
    empty: {
      type: Boolean,
      default: false,
    },
  },
  setup(props) {
    const store = usePromptSnippetsStore()
    store.snippets = props.empty ? [] : snippets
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
  </Story>
</template>
