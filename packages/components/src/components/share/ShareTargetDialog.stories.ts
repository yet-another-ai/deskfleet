import type { Meta, StoryObj } from "@storybook/vue3-vite"
import { getClient } from "@deskfleet/client/platform"
import type { AgentSessionSummary } from "@deskfleet/client/central"
import type { FileTarget, FileTransfer } from "@deskfleet/client/files"
import type { IncomingShare } from "@deskfleet/client/incoming-share"
import { provide } from "vue"
import { accountSessionKey, useAccountSession } from "../../composables/useAccountSession.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { storybookSessionSnapshot } from "../../../.storybook/storybook-fixtures.ts"
import ShareTargetDialog from "./ShareTargetDialog.vue"

const share: IncomingShare = {
  id: "share-story",
  createdAt: "2026-12-17T10:00:00.000Z",
  files: [
    { id: "file-1", name: "release-notes.pdf", size: 184_320, mimeType: "application/pdf", path: "/Documents/Shared/share-story/release-notes.pdf" },
    { id: "file-2", name: "test-report.md", size: 8_192, mimeType: "text/markdown", path: "/Documents/Shared/share-story/test-report.md" },
    { id: "file-3", name: "design-spec.pdf", size: 1_204_224, mimeType: "application/pdf", path: "/Documents/Shared/share-story/design-spec.pdf" },
    { id: "file-4", name: "screenshot.png", size: 642_048, mimeType: "image/png", path: "/Documents/Shared/share-story/screenshot.png" },
  ],
}

function sessionSummary(id: string, title: string, updatedAt: string): AgentSessionSummary {
  return {
    session: { ...storybookSessionSnapshot.session, id, title, updatedAt },
    turns: [],
    permissions: [],
    elicitations: [],
  }
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const meta = {
  title: "Domain/Git & File Transfer/ShareTargetDialog",
  component: ShareTargetDialog,
  tags: ["autodocs"],
  args: { share, mobile: false },
  parameters: { layout: "fullscreen" },
  render: args => ({
    components: { ShareTargetDialog },
    setup() {
      const base = getClient()
      const account = useAccountSession()!
      const central = {
        ...account.central,
        sessions: async (_teamId: string, machineId: string) => machineId === "machine-1"
          ? [
              sessionSummary("sess-1", "Add Storybook for UI components", "2026-12-17T09:30:00.000Z"),
              sessionSummary("sess-3", "Refactor WebRTC signaling channel", "2026-12-16T18:20:00.000Z"),
            ]
          : machineId === "machine-2"
            ? [sessionSummary("sess-4", "Fix Linux runner packaging", "2026-12-17T08:10:00.000Z")]
            : [],
      }
      provide(accountSessionKey, { ...account, central })
      const files = {
        ...base.files!,
        list: async (target: FileTarget, path?: string) => ({
          ...(await base.files!.list(target, path)),
          path: "/Users/ada/Shared",
        }),
      }
      if (args.mobile) provide(platformClientKey, { ...base, mobile: true, files })
      else provide(platformClientKey, { ...base, files })
      return { args }
    },
    template: '<div class="min-h-screen bg-ui-canvas p-6"><ShareTargetDialog v-bind="args" /></div>',
  }),
} satisfies Meta<{ share: IncomingShare; mobile: boolean }>

export default meta
type Story = StoryObj<typeof meta>

export const Landing: Story = {}

export const SendToMachine: Story = {
  play: async ({ canvasElement }) => {
    canvasElement.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')?.click()
    await waitFor(() => !!canvasElement.ownerDocument.querySelector("[data-share-path]"))
  },
}

export const AttachToSession: Story = {
  play: async ({ canvasElement }) => {
    canvasElement.querySelector<HTMLButtonElement>('[data-share-feature="session"]')?.click()
    await waitFor(() => !!canvasElement.ownerDocument.querySelector('[data-share-session-id="sess-1"]'))
    canvasElement.ownerDocument.querySelector<HTMLButtonElement>('[data-share-session-id="sess-1"]')?.click()
    const field = canvasElement.ownerDocument.querySelector<HTMLInputElement>('input[placeholder="Write a message…"]')
    if (field) {
      field.value = "Please review the attached files."
      field.dispatchEvent(new Event("input", { bubbles: true }))
    }
  },
}

export const Sending: Story = {
  render: args => ({
    components: { ShareTargetDialog },
    setup() {
      const base = getClient()
      const account = useAccountSession()!
      const duplicates = args.share.files
      const listeners = new Set<(transfers: FileTransfer[]) => void>()
      const tasks: FileTransfer[] = []
      let count = 0
      const files = {
        ...base.files!,
        list: async () => ({ path: "/Users/ada/Shared", parentPath: "/Users/ada", homePath: "/Users/ada", roots: [], entries: [] }),
        enqueue: async () => {
          const file = duplicates[count] ?? duplicates.at(-1)!
          const id = `share-transfer-${++count}`
          tasks.push({
            id,
            name: file.name,
            kind: "file",
            source: { target: { kind: "local" }, path: file.path },
            destination: { target: { kind: "machine", machineId: "machine-1", teamId: "team-1" }, path: "/Users/ada/Shared" },
            state: "transferring",
            transferredBytes: Math.floor(file.size * [0.32, 0.58, 0.76, 0.91][count - 1]!),
            totalBytes: file.size,
            bytesPerSecond: 1_258_291,
          })
          return id
        },
        transfers: async () => structuredClone(tasks),
        cancel: async (id: string) => { tasks.splice(tasks.findIndex(task => task.id === id), 1) },
        retry: async () => {},
        onChanged: (listener: (transfers: FileTransfer[]) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      }
      provide(accountSessionKey, account)
      provide(platformClientKey, { ...base, ...(args.mobile ? { mobile: true } : {}), files })
      return { args }
    },
    template: '<div class="min-h-screen bg-ui-canvas p-6"><ShareTargetDialog v-bind="args" /></div>',
  }),
  play: async ({ canvasElement }) => {
    const page = canvasElement.ownerDocument
    canvasElement.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')?.click()
    await waitFor(() => !!page.querySelector("[data-share-path]"))
    page.querySelector<HTMLButtonElement>("[data-share-send]")?.click()
    await waitFor(() => !!page.querySelector("[data-share-progress]"))
  },
}

export const MobileSendToMachine: Story = {
  args: { mobile: true },
  play: SendToMachine.play,
}

export const MobileAttachToSession: Story = {
  args: { mobile: true },
  play: AttachToSession.play,
}

export const MobileSending: Story = {
  args: { mobile: true },
  render: Sending.render,
  play: async ({ canvasElement }) => {
    const page = canvasElement.ownerDocument
    canvasElement.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')?.click()
    await waitFor(() => !!page.querySelector("[data-share-path]"))
    page.querySelector<HTMLButtonElement>("[data-share-send-mobile]")?.click()
    await waitFor(() => !!page.querySelector("[data-share-progress]"))
  },
}
