import { onScopeDispose, provide } from "vue"
import type { Meta, StoryObj } from "@storybook/vue3-vite"
import type { CentralApi } from "@deskfleet/client/central"
import type { SuperAgentMessage } from "@deskfleet/client/super-agent"
import { accountSessionKey, createAccountSession } from "../../composables/useAccountSession.ts"
import { createStorybookCentral } from "../../../.storybook/storybook-fixtures.ts"
import SuperAgentView from "../../views/SuperAgentView.vue"

const at = "2026-12-01T09:12:00Z"

const conversation: SuperAgentMessage[] = [
  { id: "m1", role: "user", text: "We want to cut the 0.27 release on Thursday. What is still open?", at, senderId: "user-1" },
  {
    id: "m2",
    role: "assistant",
    at,
    text: "Three things are still open for Thursday:\n\n"
      + "1. **Refresh-token race** — a fix is in review on `fix/auth-single-flight`.\n"
      + "2. **ARM nightly timeout** — intermittent, no owner yet.\n"
      + "3. **Release notes** — drafted, waiting on the performance numbers.\n\n"
      + "The ARM timeout is the only one without an owner. Do you want me to open a ticket for it?",
  },
  { id: "m3", role: "user", text: "Yes, open it and assign the perf numbers to me.", at, senderId: "user-2" },
]

/**
 * Builds an account session over the shared Storybook central with the team-level Super
 * Agent switched on, so the hosted conversation surface renders with real content
 * instead of its empty state.
 */
function hostedAccount(overrides: Partial<CentralApi> = {}) {
  const central = createStorybookCentral()
  Object.assign(central, {
    superAgentAvailability: async () => ({ enabled: true }),
    superAgentSessions: async () => [
      { sessionId: "release", title: "Cut the 0.27 release", lastActiveAt: Date.parse(at) },
      { sessionId: "hiring", title: "Interview loop scheduling", lastActiveAt: Date.parse(at) - 86_400_000 },
    ],
    superAgentHistory: async () => ({ nextIndex: conversation.length, status: "idle", messages: conversation }),
    ...overrides,
  })
  return createAccountSession(central)
}

function story(overrides: Partial<CentralApi> = {}) {
  return () => ({
    components: { SuperAgentView },
    setup() {
      const account = hostedAccount(overrides)
      provide(accountSessionKey, account)
      onScopeDispose(account.dispose)
    },
    template: `
      <div class="flex h-[760px] w-full flex-col bg-ui-canvas text-ui-text">
        <SuperAgentView />
      </div>
    `,
  })
}

const meta = {
  title: "Domain/Super Agent/SuperAgentView",
  component: SuperAgentView,
  parameters: { layout: "fullscreen" },
  render: story(),
} satisfies Meta<typeof SuperAgentView>

export default meta
type Story = StoryObj<typeof meta>

/** A hosted team conversation with committed history. */
export const HostedConversation: Story = {}

/** First run: no conversation selected, so the welcome state and its prompts show. */
export const Welcome: Story = {
  render: story({ superAgentSessions: async () => [] }),
}

/** The team has exhausted its included allowance, so sending is blocked. */
export const QuotaReached: Story = {
  render: story({
    superAgentUsage: async () => ({
      runtimeConfigured: true,
      admitted: false,
      usedCredits: "500",
      includedCredits: 500,
      usedTokens: 0,
      includedTokens: null,
      plan: "pro",
      start: "2026-11-01T00:00:00Z",
      end: "2026-12-01T00:00:00Z",
    }),
  }),
}

/** The hosted runtime is unreachable, which stacks a notice above the composer. */
export const RuntimeOffline: Story = {
  render: story({
    superAgentUsage: async () => ({
      runtimeConfigured: false,
      admitted: false,
      usedCredits: "0",
      includedCredits: null,
      usedTokens: 0,
      includedTokens: null,
      plan: "pro",
      start: "2026-11-01T00:00:00Z",
      end: "2026-12-01T00:00:00Z",
    }),
  }),
}
