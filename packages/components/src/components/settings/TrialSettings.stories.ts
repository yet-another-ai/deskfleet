import type { Meta, StoryObj } from "@storybook/vue3-vite"
import TrialSettings from "./TrialSettings.vue"

const meta = {
  title: "Settings/TrialSettings",
  component: TrialSettings,
  args: {
    api: {
      trialSettings: async () => ({ trialDays: 7 }),
      updateTrialSettings: async settings => settings,
    },
    confirmed: async action => action(),
  },
  render: args => ({
    components: { TrialSettings },
    setup() {
      return { args }
    },
    template: '<div style="max-width: 768px; margin: 0 auto"><TrialSettings v-bind="args" /></div>',
  }),
} satisfies Meta<typeof TrialSettings>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const Disabled: Story = {
  args: {
    api: {
      trialSettings: async () => ({ trialDays: 0 }),
      updateTrialSettings: async settings => settings,
    },
  },
}
