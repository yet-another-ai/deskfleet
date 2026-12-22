import type { Meta, StoryObj } from "@storybook/vue3-vite"
import GitChangesToolbar from "./GitChangesToolbar.vue"

const meta = {
  title: "Domain/Git & File Transfer/GitChangesToolbar",
  component: GitChangesToolbar,
  tags: ["autodocs"],
  args: {
    summary: { files: 4, additions: 38, deletions: 12 },
    viewedCount: 2,
    expandedCount: 1,
    allExpanded: false,
    viewMode: "unified",
    wrap: false,
    hideViewed: false,
    disabled: false,
  },
} satisfies Meta<typeof GitChangesToolbar>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const AllViewed: Story = {
  args: {
    viewedCount: 4,
    allExpanded: true,
    expandedCount: 4,
    hideViewed: true,
  },
}
