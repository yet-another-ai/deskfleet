import type { Meta, StoryObj } from "@storybook/vue3-vite"
import { usePromptSnippetsStore, type PromptSnippet } from "../../stores/prompt-snippets.ts"
import PromptSnippetsSettings from "./PromptSnippetsSettings.vue"

const snippets: PromptSnippet[] = [
  { id: "release", command: "release", description: "Prepare release notes", content: "Draft release notes from the merged changes, grouped by user impact." },
  { id: "review", command: "review", description: "Review a diff", content: "Review the pending changes for regressions, missing tests, and unclear names." },
  { id: "handoff", command: "handoff", description: "Write a handoff note", content: "Summarize the current state for the next teammate:\n\n- What changed\n- What remains\n- Risks" },
]

const meta = {
  title: "Features/Settings/PromptSnippetsSettings",
  component: PromptSnippetsSettings,
  globals: { backgrounds: { grid: false } },
  render: (_, context) => ({
    components: { PromptSnippetsSettings },
    setup() {
      const store = usePromptSnippetsStore()
      store.snippets = context.name === "Empty" ? [] : snippets
      return {}
    },
    template: '<div class="mx-auto max-w-3xl"><PromptSnippetsSettings /></div>',
  }),
} satisfies Meta<typeof PromptSnippetsSettings>

export default meta
type Story = StoryObj<typeof meta>

export const WithSnippets: Story = {}
export const Empty: Story = {}
