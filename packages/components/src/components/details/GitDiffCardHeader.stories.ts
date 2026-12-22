import type { Meta, StoryObj } from "@storybook/vue3-vite"
import GitDiffCardHeader from "./GitDiffCardHeader.vue"

const meta = {
  title: "Domain/Git & File Transfer/GitDiffCardHeader",
  component: GitDiffCardHeader,
  tags: ["autodocs"],
  args: {
    repositoryId: "repo-1",
    expanded: false,
    viewed: false,
    change: {
      path: "packages/components/src/components/details/GitDiffCardHeader.vue",
      previousPath: "packages/components/src/components/details/GitChangeFile.vue",
      kind: "staged",
      status: "renamed",
      additions: 24,
      deletions: 6,
    },
  },
} satisfies Meta<typeof GitDiffCardHeader>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const Viewed: Story = {
  args: {
    viewed: true,
    expanded: true,
  },
}
