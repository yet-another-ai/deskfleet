import type { Meta, StoryObj } from "@storybook/vue3-vite"
import type { IncomingShare } from "@deskfleet/client/incoming-share"
import ShareTargetDialog from "./ShareTargetDialog.vue"

const share: IncomingShare = {
  id: "share-story",
  createdAt: "2026-12-17T10:00:00.000Z",
  files: [
    { id: "file-1", name: "release-notes.pdf", size: 184_320, mimeType: "application/pdf", path: "/Documents/Shared/share-story/release-notes.pdf" },
    { id: "file-2", name: "test-report.md", size: 8_192, mimeType: "text/markdown", path: "/Documents/Shared/share-story/test-report.md" },
  ],
}

const meta = {
  title: "Domain/Git & File Transfer/ShareTargetDialog",
  component: ShareTargetDialog,
  tags: ["autodocs"],
  args: { share },
  parameters: { layout: "fullscreen" },
  render: args => ({
    components: { ShareTargetDialog },
    setup: () => ({ args }),
    template: `<div class="min-h-screen bg-ui-canvas p-6"><ShareTargetDialog v-bind="args" /></div>`,
  }),
} satisfies Meta<typeof ShareTargetDialog>

export default meta
type Story = StoryObj<typeof meta>

export const SessionDestination: Story = {}

export const MachineFolderDestination: Story = {}
