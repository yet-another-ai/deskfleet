import type { Meta, StoryObj } from "@storybook/vue3-vite"
import GitChanges from "./GitChanges.vue"

const meta = {
  title: "Domain/Git & File Transfer/GitChanges",
  component: GitChanges,
  tags: ["autodocs"],
  args: {
    sessionId: "sess-1",
    enabled: true,
  },
} satisfies Meta<typeof GitChanges>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: args => ({
    components: { GitChanges },
    setup: () => ({ args }),
    template: `
      <div class="flex h-[560px] w-[880px] max-w-full overflow-hidden rounded-xl border border-ui-border bg-ui-canvas text-ui-text">
        <GitChanges v-bind="args" />
      </div>
    `,
  }),
}
