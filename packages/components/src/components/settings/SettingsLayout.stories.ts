import type { Meta, StoryObj } from "@storybook/vue3-vite"
import { Bell, Bot, Code, Info, Palette, Plug, ShieldCheck, SlidersHorizontal } from "@lucide/vue"
import SettingsLayout, { type SettingsSectionItem } from "./SettingsLayout.vue"

const sections: SettingsSectionItem[] = [
  { to: { name: "settings-preferences" }, icon: SlidersHorizontal, label: "Preferences", group: "general", tone: "accent" },
  { to: { name: "settings-appearance" }, icon: Palette, label: "Appearance", value: "Dark", group: "general", tone: "violet" },
  { to: { name: "settings-notifications" }, icon: Bell, label: "Notifications", group: "general", tone: "amber" },
  { to: { name: "settings-permissions" }, icon: ShieldCheck, label: "Permissions", group: "integrations", tone: "emerald" },
  { to: { name: "settings-agents" }, icon: Bot, label: "Agents", value: "3", group: "integrations", tone: "sky" },
  { to: { name: "settings-mcp-servers" }, icon: Plug, label: "MCP Servers", group: "integrations", tone: "emerald" },
  { to: { name: "settings-developer" }, icon: Code, label: "Developer settings", group: "system", tone: "slate" },
  { to: { name: "settings-about" }, icon: Info, label: "About", group: "system", tone: "sky" },
]

const meta = {
  title: "Foundational/Layout & Chrome/SettingsLayout",
  component: SettingsLayout,
  tags: ["autodocs"],
  args: { title: "Settings", sections, index: false, indexRoute: { name: "settings" }, wide: false },
  render: (args) => ({
    components: { SettingsLayout },
    setup: () => ({ args }),
    template: `
      <div class="h-[480px] flex border border-ui-border rounded-xl overflow-hidden bg-ui-canvas">
        <SettingsLayout v-bind="args">
          <h1 class="ui-page-title mb-4">Preferences</h1>
          <p class="text-sm text-ui-text-muted">Configure local machine behavior, startup options, and worktree storage locations.</p>
        </SettingsLayout>
      </div>
    `,
  }),
} satisfies Meta<typeof SettingsLayout>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
export const MobileIndex: Story = { args: { index: true }, globals: { viewport: { value: "mobile1", isRotated: false } } }
