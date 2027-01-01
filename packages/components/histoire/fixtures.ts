import { adminPlanQuotasFixture, creditRatesFixture, planCatalogFixture } from "../src/test/plan-quotas.ts"
import { computed, type ComputedRef } from "vue"
import { createPinia } from "pinia"
import { createMemoryHistory, createRouter } from "vue-router"
import { configureClient } from "@deskfleet/client/platform"
import { DEFAULT_APPEARANCE_SETTINGS } from "@deskfleet/client/appearance"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { applyHostSettingsPatch, defaultHostSettings } from "@deskfleet/protocol/host-settings"
import type { CentralApi, CentralEvent, LocalEnrollment, Machine, SiteAdministrationApi, SiteSettings, TurnSettings, Team, TeamMember, TeamTurnSettings, TeamTurnSettingsUpdate } from "@deskfleet/client/central"
import type { AdminTeamBilling, TeamBilling } from "@deskfleet/client/billing"
import type { AiUsageQuery, TeamAiUsage, TeamAiUsageSessions } from "@deskfleet/client/ai-usage"
import type { CatalogDirectory, CatalogSnapshot, CatalogWorkspace } from "@deskfleet/client/catalog"
import type { FileEntry, FileListing, FileTransfer } from "@deskfleet/client/files"
import type { McpServerConfig, McpServerInput, McpServerSnapshot } from "@deskfleet/client/mcp-servers"
import type { ScheduleInput, ScheduleRun, ScheduledTask } from "@deskfleet/client/schedules"
import type { SystemStatus } from "@deskfleet/client/system"
import type { AgentConfiguration } from "@deskfleet/client/agent-configuration"
import type { ProviderDisplay } from "@deskfleet/client/providers"
import type { AgentElicitation, AgentEvent, AgentPermission, AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import { AGENT_PROVIDER_TEMPLATES, type AgentProviderConfig } from "@deskfleet/protocol/provider"
import { accountSessionKey, createAccountSession, type AccountSession } from "../src/composables/useAccountSession.ts"
import { appearanceStoreKey, useAppearanceStore } from "../src/stores/appearance.ts"
import { useFleetStore } from "../src/stores/fleet.ts"
import { useAgentSessionsStore } from "../src/stores/agent-sessions.ts"
import { useProvidersStore } from "../src/stores/providers.ts"
import { useTerminalsStore } from "../src/stores/terminals.ts"
import { useLayoutStore } from "../src/stores/layout.ts"
import { usePinnedSessionsStore } from "../src/stores/pinned-sessions.ts"
import { agentResourceContextKey, type AgentResourceContext } from "../src/services/agent-resources.ts"

export const storyProviders: ProviderDisplay[] = [
  { id: "claude-code", name: "Claude Code", template: "claude-code", icon: "claude" },
  { id: "codex", name: "Codex", template: "codex", icon: "openai" },
  { id: "cursor", name: "Cursor", template: "cursor", icon: "cursor" },
  { id: "grok", name: "Grok", template: "grok", icon: "grok" },
]

const storyProviderProfiles: AgentProviderConfig[] = [
  { id: "claude-code", name: "Claude Code", template: "claude-code", icon: "claude", binaryPath: "/usr/local/bin/claude", env: { ANTHROPIC_API_KEY: "sk-ant-***" } },
  { id: "codex", name: "Codex", template: "codex", icon: "openai", binaryPath: "/usr/local/bin/codex", env: {} },
  { id: "cursor", name: "Cursor", template: "cursor", icon: "cursor", binaryPath: "/usr/local/bin/agent", env: {} },
]

const storyTeams: Team[] = [
  { id: "team-1", name: "Core Engineering", role: "owner" },
  { id: "team-2", name: "Design Systems", role: "member" },
]

const storyMembers: TeamMember[] = [
  { userId: "user-1", name: "Ada Lovelace", email: "ada@deskfleet.dev", role: "owner" },
  { userId: "user-2", name: "Grace Hopper", email: "grace@deskfleet.dev", role: "admin" },
  { userId: "user-3", name: "Alan Turing", email: "alan@deskfleet.dev", role: "member" },
]

const storyMachines: Machine[] = [
  { id: "machine-1", teamId: "team-1", name: "MacBook Pro (Studio)", originId: "origin-1", localMachineId: "local-1", online: true, capabilities: { desktop: true }, lastSeenAt: "2026-10-29T14:30:00Z" },
  { id: "machine-2", teamId: "team-1", name: "Linux Build Server", originId: "origin-2", localMachineId: "local-2", online: true, capabilities: { desktop: false }, lastSeenAt: "2026-10-29T14:28:00Z" },
  { id: "machine-3", teamId: "team-1", name: "Windows GPU Workstation", originId: "origin-3", localMachineId: "local-3", online: false, capabilities: { desktop: true }, lastSeenAt: "2026-10-28T09:15:00Z" },
]

const storyMcpServers: McpServerConfig[] = [
  { id: "mcp-1", name: "filesystem", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"], env: {}, enabled: true },
  { id: "mcp-2", name: "github", transport: "http", url: "https://mcp.github.example/sse", headers: { Authorization: "Bearer ghp_***" }, enabled: true },
  { id: "mcp-3", name: "postgres-Staging", transport: "stdio", command: "uvx", args: ["mcp-server-postgres"], env: { DATABASE_URL: "postgres://localhost/app" }, enabled: false },
]

const storySchedules: ScheduledTask[] = [
  {
    id: "sched-1",
    title: "Daily Dependency Audit",
    enabled: true,
    workspaceId: "ws-1",
    target: { kind: "new", provider: "claude-code", context: "worktree" },
    prompt: "Check outdated dependencies and open a report if security advisories exist.",
    trigger: { kind: "daily", time: "09:00", timeZone: "Asia/Shanghai" },
    nextRunAt: "2026-10-30T01:00:00Z",
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-29T01:00:00Z",
    lastRun: {
      id: "run-101",
      sessionId: "sess-1",
      state: "completed",
      scheduledFor: "2026-10-29T01:00:00Z",
      startedAt: "2026-10-29T01:00:00Z",
      finishedAt: "2026-10-29T01:02:14Z",
    },
    runs: [
      {
        id: "run-101",
        sessionId: "sess-1",
        state: "completed",
        scheduledFor: "2026-10-29T01:00:00Z",
        startedAt: "2026-10-29T01:00:00Z",
        finishedAt: "2026-10-29T01:02:14Z",
      },
      {
        id: "run-100",
        sessionId: "sess-2",
        state: "failed",
        scheduledFor: "2026-10-28T01:00:00Z",
        startedAt: "2026-10-28T01:00:00Z",
        finishedAt: "2026-10-28T01:00:45Z",
        error: "Provider rate limit exceeded",
      },
    ],
  },
  {
    id: "sched-2",
    title: "Weekly E2E Smoke Suite",
    enabled: false,
    workspaceId: "ws-2",
    target: { kind: "new", provider: "codex", context: "directory" },
    prompt: "Run the full smoke suite and summarize flaky tests.",
    trigger: { kind: "weekly", weekdays: [1, 4], time: "18:30", timeZone: "UTC" },
    createdAt: "2026-10-10T00:00:00Z",
    updatedAt: "2026-10-25T00:00:00Z",
    runs: [],
  },
]

export const storySystemStatus: SystemStatus = {
  sampledAt: Date.now(),
  cpuUsagePercent: 34.2,
  memoryUsedBytes: 41_231_686_041,
  memoryTotalBytes: 68_719_476_736,
  swapUsedBytes: 1_073_741_824,
  swapTotalBytes: 8_589_934_592,
  cpuModel: "Apple M3 Max",
  logicalCpuCount: 16,
  os: "macOS 15.2",
  arch: "arm64",
  uptimeSeconds: 345_600,
  battery: { percent: 68.4, state: "charging" },
  daemonVersion: "0.4.2",
}

const storyFileEntries: FileEntry[] = [
  { name: "src", path: "/workspace/deskfleet/src", kind: "directory", size: 0, modifiedAt: 1_761_739_200_000 },
  { name: "package.json", path: "/workspace/deskfleet/package.json", kind: "file", size: 2450, modifiedAt: 1_761_737_400_000 },
  { name: "README.md", path: "/workspace/deskfleet/README.md", kind: "file", size: 8192, modifiedAt: 1_761_668_400_000 },
  { name: ".env.example", path: "/workspace/deskfleet/.env.example", kind: "file", size: 512, modifiedAt: 1_760_950_800_000 },
]

export const storyFileTransfers: FileTransfer[] = [
  {
    id: "tr-1",
    name: "release-bundle.tar.gz",
    kind: "file",
    source: { target: { kind: "local" }, path: "/Users/ada/Downloads/release-bundle.tar.gz" },
    destination: { target: { kind: "machine", machineId: "machine-1", teamId: "team-1" }, path: "/workspace/deskfleet/release-bundle.tar.gz" },
    state: "transferring",
    transferredBytes: 15_728_640,
    totalBytes: 31_457_280,
    bytesPerSecond: 5_242_880,
  },
  {
    id: "tr-2",
    name: "config.json",
    kind: "file",
    source: { target: { kind: "machine", machineId: "machine-1", teamId: "team-1" }, path: "/workspace/deskfleet/config.json" },
    destination: { target: { kind: "local" }, path: "/Users/ada/Desktop/config.json" },
    state: "conflict",
    transferredBytes: 0,
    totalBytes: 4096,
    bytesPerSecond: 0,
  },
  {
    id: "tr-3",
    name: "build-logs.txt",
    kind: "file",
    source: { target: { kind: "machine", machineId: "machine-1", teamId: "team-1" }, path: "/workspace/deskfleet/build-logs.txt" },
    destination: { target: { kind: "local" }, path: "/Users/ada/Desktop/build-logs.txt" },
    state: "completed",
    transferredBytes: 128_000,
    totalBytes: 128_000,
    bytesPerSecond: 0,
  },
]

const storyBilling: TeamBilling = {
  plan: "pro",
  planCatalog: planCatalogFixture().map(entry => entry.plan === "pro" ? { ...entry, maxActiveSessions: 25, maxTurnsPerSession: 200, maxMembers: 10, turnBytes: 10_737_418_240 } : entry),
  limits: {
    teamTurnServers: true, superAgentTokens: 0,
    maxActiveSessions: 25,
    maxTurnsPerSession: 200,
    maxMembers: 10,
    turnBytes: 10_737_418_240,
  },
  usage: {
    relayedBytes: "3221225472",
    activeSessionCount: 8,
    memberCount: 3,
  },
  period: {
    start: "2026-10-01T00:00:00Z",
    end: "2026-11-01T00:00:00Z",
  },
  nextResetAt: "2026-11-01T00:00:00Z",
  enterpriseOverride: false,
  subscription: {
    plan: "pro",
    status: "active",
    paidThrough: "2026-11-01T00:00:00Z",
    cancelAtPeriodEnd: false,
  },
  paymentsAvailable: true,
  canManageBilling: true,
  enterpriseContactEmail: "sales@deskfleet.dev",
}

const storyAiUsage: TeamAiUsage = {
  period: "30d",
  timeZone: "UTC",
  from: "2026-09-30T00:00:00Z",
  to: "2026-10-29T23:59:59Z",
  lastSyncedAt: "2026-10-29T14:00:00Z",
  totals: {
    totalTokens: 4_850_000,
    inputTokens: 3_200_000,
    outputTokens: 1_150_000,
    cachedReadTokens: 400_000,
    cachedWriteTokens: 50_000,
    thoughtTokens: 50_000,
    turnCount: 342,
    reportedTurnCount: 340,
  },
  buckets: [
    { start: "2026-10-25T00:00:00Z", totalTokens: 820_000, turnCount: 58, reportedTurnCount: 58, models: { "claude-sonnet-4-5": 520_000, "gpt-5-codex": 300_000 }, members: { "user-1": 500_000, "user-2": 320_000 } },
    { start: "2026-10-26T00:00:00Z", totalTokens: 640_000, turnCount: 45, reportedTurnCount: 45, models: { "claude-sonnet-4-5": 400_000, "gpt-5-codex": 240_000 }, members: { "user-1": 380_000, "user-2": 260_000 } },
    { start: "2026-10-27T00:00:00Z", totalTokens: 1_120_000, turnCount: 82, reportedTurnCount: 81, models: { "claude-sonnet-4-5": 700_000, "gpt-5-codex": 420_000 }, members: { "user-1": 640_000, "user-2": 480_000 } },
    { start: "2026-10-28T00:00:00Z", totalTokens: 980_000, turnCount: 71, reportedTurnCount: 70, models: { "claude-sonnet-4-5": 600_000, "gpt-5-codex": 380_000 }, members: { "user-1": 560_000, "user-2": 420_000 } },
    { start: "2026-10-29T00:00:00Z", totalTokens: 1_290_000, turnCount: 86, reportedTurnCount: 86, models: { "claude-sonnet-4-5": 730_000, "gpt-5-codex": 560_000 }, members: { "user-1": 720_000, "user-2": 570_000 } },
  ],
  heatmap: [
    { date: "2026-10-25", totalTokens: 820_000, turnCount: 58, reportedTurnCount: 58 },
    { date: "2026-10-26", totalTokens: 640_000, turnCount: 45, reportedTurnCount: 45 },
    { date: "2026-10-27", totalTokens: 1_120_000, turnCount: 82, reportedTurnCount: 81 },
    { date: "2026-10-28", totalTokens: 980_000, turnCount: 71, reportedTurnCount: 70 },
    { date: "2026-10-29", totalTokens: 1_290_000, turnCount: 86, reportedTurnCount: 86 },
  ],
  models: [
    { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", totalTokens: 2_950_000, turnCount: 210, reportedTurnCount: 210 },
    { id: "gpt-5-codex", name: "GPT-5 Codex", totalTokens: 1_900_000, turnCount: 132, reportedTurnCount: 130 },
  ],
  members: [
    { id: "user-1", name: "Ada Lovelace", totalTokens: 2_800_000, turnCount: 195, reportedTurnCount: 195 },
    { id: "user-2", name: "Grace Hopper", totalTokens: 2_050_000, turnCount: 147, reportedTurnCount: 145 },
  ],
}

const storyCatalog: CatalogSnapshot = {
  teamId: "team-1",
  machineId: "machine-1",
  machineName: "MacBook Pro (Studio)",
  sessionIds: ["sess-1", "sess-2"],
  workspaces: [
    {
      id: "ws-1",
      name: "deskfleet-monorepo",
      worktrees: [
        { id: "wt-main-1", workspaceId: "ws-1", directories: [{ path: "/workspace/deskfleet" }, { path: "/workspace/deskfleet-docs" }] },
        { id: "wt-sess-1", workspaceId: "ws-1", sessionId: "sess-1", directories: [{ path: "/workspace/.worktrees/sess-1" }] },
        { id: "wt-sess-2", workspaceId: "ws-1", sessionId: "sess-2", directories: [{ path: "/workspace/.worktrees/sess-2" }] },
      ],
    },
    {
      id: "ws-2",
      name: "cloud-control-plane",
      worktrees: [
        { id: "wt-main-2", workspaceId: "ws-2", directories: [{ path: "/workspace/cloud-api" }] },
      ],
    },
  ],
  sessions: [],
}

const storyBeforeLines = Array.from({ length: 27 }, (_, index) => `// context line ${index + 1}`)
storyBeforeLines[9] = '    variant: { type: String as PropType<"default" | "primary" | "danger" | "ghost">, default: "default" },'
storyBeforeLines[10] = '    size: { type: String as PropType<"default" | "sm" | "icon">, default: "default" },'
storyBeforeLines[11] = "    disabled: Boolean,"
storyBeforeLines[12] = "  },"
storyBeforeLines[13] = "})"
storyBeforeLines[14] = "</script>"
storyBeforeLines[19] = '  const note = "hello"'

const storyAfterLines = [
  ...storyBeforeLines.slice(0, 12),
  "    loading: Boolean,",
  ...storyBeforeLines.slice(12, 19),
  '    const note = "hello"',
  ...storyBeforeLines.slice(20),
]

const storyWhitespaceHunk = [
  "@@ -19,3 +20,3 @@",
  " // context line 19",
  '-  const note = "hello"',
  '+    const note = "hello"',
  " // context line 21",
].join("\n")

export const storyPatch = `diff --git a/packages/components/src/components/common/UiButton.vue b/packages/components/src/components/common/UiButton.vue
index 12a4b8c..89e1f20 100644
--- a/packages/components/src/components/common/UiButton.vue
+++ b/packages/components/src/components/common/UiButton.vue
@@ -10,6 +10,7 @@ export default defineComponent({
     variant: { type: String as PropType<"default" | "primary" | "danger" | "ghost">, default: "default" },
     size: { type: String as PropType<"default" | "sm" | "icon">, default: "default" },
     disabled: Boolean,
+    loading: Boolean,
   },
 })
 </script>
`

export function makeConfiguration(providerId = "claude-code"): AgentConfiguration {
  const provider = storyProviders.find(p => p.id === providerId) ?? storyProviders[0]!
  return {
    provider,
    models: {
      id: "model",
      currentValue: "claude-sonnet-4-5",
      options: [
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
        { id: "claude-opus-4-5", name: "Claude Opus 4.5" },
      ],
    },
    reasoningEfforts: {
      id: "reasoning_effort",
      currentValue: "medium",
      options: [
        { id: "low", name: "Low" },
        { id: "medium", name: "Medium" },
        { id: "high", name: "High" },
      ],
    },
    modes: {
      id: "mode",
      currentValue: "agent",
      options: [
        { id: "agent", name: "Agent" },
        { id: "plan", name: "Plan" },
        { id: "ask", name: "Ask" },
      ],
    },
    commands: [
      { name: "review", description: "Review pending git changes for bugs and style issues" },
      { name: "compact", description: "Summarize conversation context" },
    ],
    skills: [
      { id: "rust-skills", name: "rust-skills", description: "Comprehensive Rust coding guidelines", invocation: "/rust-skills" },
      { id: "vueuse-functions", name: "vueuse-functions", description: "Apply VueUse composables cleanly", invocation: "/vueuse-functions" },
    ],
  }
}

export const storyPermission: AgentPermission = {
  id: "perm-1",
  sessionId: "sess-1",
  runGeneration: 1,
  turnId: "turn-1",
  state: "pending",
  createdAt: "2026-10-29T14:20:00Z",
  request: {
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "tc-bash-1",
      title: "pnpm --filter @deskfleet/components test",
      kind: "execute",
      status: "pending",
      rawInput: { command: "pnpm --filter @deskfleet/components test" },
    },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Always allow in session", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ],
  },
}

export const storyElicitation: AgentElicitation = {
  id: "elic-1",
  sessionId: "sess-1",
  runGeneration: 1,
  turnId: "turn-1",
  state: "pending",
  createdAt: "2026-10-29T14:21:00Z",
  request: {
    sessionId: "sess-1",
    toolCallId: "tc-question-1",
    mode: "form",
    message: "Which target environment should we configure for the Story build?",
    requestedSchema: {
      type: "object",
      properties: {
        environment: {
          type: "string",
          title: "Environment",
          oneOf: [
            { const: "development", title: "Development (Recommended)", description: "Interactive hot-reload with mock daemon state" },
            { const: "static", title: "Static Docs Bundle", description: "Pre-built static HTML for CI artifacts" },
          ],
        },
        includeTests: {
          type: "boolean",
          title: "Include interaction tests",
          description: "Run play functions automatically",
        },
      },
      required: ["environment"],
    },
  },
}

export const storyPlanApproval: AgentElicitation = {
  id: "elic-plan-1",
  sessionId: "sess-1",
  runGeneration: 1,
  turnId: "turn-1",
  state: "pending",
  createdAt: "2026-10-29T14:22:00Z",
  request: {
    sessionId: "sess-1",
    toolCallId: "tc-plan-1",
    mode: "form",
    message: "Introduce Story 10 for @deskfleet/components",
    requestedSchema: { type: "object", properties: {} },
    _meta: {
      deskfleet: {
        cursorPlan: {
          name: "Introduce Story 10 for @deskfleet/components",
          overview: "Configure Story with UnoCSS, Vue I18n, and mock stores, then add stories for all 130 reusable components.",
          plan: "1. Setup `histoire.config.ts` and `histoire/setup.browser.ts`.\n2. Provide seeded Pinia stores and mock Desktop API.\n3. Add stories covering props and state variants for every component.",
          todos: [
            { id: "todo-1", content: "Configure Story Vite plugins", status: "completed" },
            { id: "todo-2", content: "Seed Pinia and AccountSession fixtures", status: "in_progress" },
            { id: "todo-3", content: "Create stories for all component categories", status: "pending" },
          ],
          isProject: false,
        },
      },
    },
  },
}

export const storySessionSnapshot: AgentSnapshot = {
  session: {
    id: "sess-1",
    workspaceId: "ws-1",
    provider: "claude-code",
    title: "Add Story for UI components",
    context: "worktree",
    lifecycle: "ready",
    archiveState: "active",
    lastEventSeq: "6",
    createdAt: "2026-10-29T14:00:00Z",
    updatedAt: "2026-10-29T14:25:00Z",
    capabilities: { steering: true, resume: true },
  },
  runs: [{ sessionId: "sess-1", generation: 1, state: "running", startedAt: "2026-10-29T14:00:00Z" }],
  inputs: [
    {
      id: "inp-1",
      sessionId: "sess-1",
      submissionCommandId: "cmd-1",
      author: { kind: "user", userId: "Ada Lovelace" },
      content: [{ type: "text", text: "Let's add Story stories for all reusable Vue components in @deskfleet/components." }],
      acceptedSeq: "1",
      state: "delivered",
      requestedDelivery: "backlog",
      actualDelivery: "turn_start",
      createdAt: "2026-10-29T14:00:05Z",
    },
    {
      id: "inp-2",
      sessionId: "sess-1",
      submissionCommandId: "cmd-2",
      author: { kind: "user", userId: "Grace Hopper" },
      content: [{ type: "text", text: "Make sure dark mode and Chinese locale can be toggled from the toolbar." }],
      acceptedSeq: "5",
      state: "pending",
      requestedDelivery: "backlog",
      createdAt: "2026-10-29T14:23:00Z",
    },
  ],
  turns: [
    {
      id: "turn-1",
      sessionId: "sess-1",
      initialInputId: "inp-1",
      dispatchCommandId: "cmd-1",
      runGeneration: 1,
      state: "running",
      startedAt: "2026-10-29T14:00:06Z",
      usage: {
        inputTokens: 14_200,
        outputTokens: 1_850,
        cachedReadTokens: 8_000,
        totalTokens: 24_050,
      },
    },
  ],
  permissions: [storyPermission],
  elicitations: [storyElicitation],
}

export const storySessionEvents: AgentEvent[] = [
  {
    sessionId: "sess-1",
    seq: "1",
    kind: "input",
    payload: storySessionSnapshot.inputs[0]!,
    createdAt: "2026-10-29T14:00:05Z",
    runGeneration: 1,
    turnId: "turn-1",
  },
  {
    sessionId: "sess-1",
    seq: "2",
    kind: "acp",
    payload: {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Inspecting the component directory structure under `packages/components/src/components`." },
      },
    },
    createdAt: "2026-10-29T14:00:10Z",
    runGeneration: 1,
    turnId: "turn-1",
  },
  {
    sessionId: "sess-1",
    seq: "3",
    kind: "acp",
    payload: {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-read-1",
        title: "Read packages/components/uno.config.ts",
        kind: "read",
        status: "completed",
        locations: [{ path: "/workspace/deskfleet/packages/components/uno.config.ts", line: 1 }],
      },
    },
    createdAt: "2026-10-29T14:00:15Z",
    runGeneration: 1,
    turnId: "turn-1",
  },
  {
    sessionId: "sess-1",
    seq: "4",
    kind: "acp",
    payload: {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: "Configure Story with UnoCSS and Vue I18n", priority: "high", status: "completed" },
          { content: "Create stories for all 130 components", priority: "high", status: "in_progress" },
          { content: "Verify controls and state variants", priority: "medium", status: "pending" },
        ],
      },
    },
    createdAt: "2026-10-29T14:00:25Z",
    runGeneration: 1,
    turnId: "turn-1",
  },
  {
    sessionId: "sess-1",
    seq: "5",
    kind: "acp",
    payload: {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "I have inspected the component hierarchy and set up the Story configuration.\n\n```ts\nexport const variant = 'primary'\n```\n\nNext, I will run the test suite to verify the component stories.",
        },
      },
    },
    createdAt: "2026-10-29T14:01:00Z",
    runGeneration: 1,
    turnId: "turn-1",
  },
  {
    sessionId: "sess-1",
    seq: "6",
    kind: "permission",
    payload: storyPermission,
    createdAt: "2026-10-29T14:20:00Z",
    runGeneration: 1,
    turnId: "turn-1",
  },
]

const storyArchivedSessionRecord: AgentSessionRecord = {
  id: "sess-2",
  workspaceId: "ws-1",
  provider: "codex",
  title: "Refactor WebRTC signaling channel",
  context: "worktree",
  lifecycle: "ready",
  archiveState: "archived",
  lastEventSeq: "2",
  createdAt: "2026-10-25T10:00:00Z",
  updatedAt: "2026-10-25T11:30:00Z",
  capabilities: { steering: true, resume: true },
}

export function createStoryCentral(): CentralApi & SiteAdministrationApi {
  let planQuotas = adminPlanQuotasFixture()
  let rates = { ...creditRatesFixture }
  const listeners = new Set<(event: CentralEvent) => void>()
  let site: SiteSettings = {
    siteName: "DeskFleet Cloud",
    announcement: "Scheduled maintenance on Sunday 02:00 UTC.",
    allowTeamCreation: true,
    telemetryEnabled: false,
    termsOfServiceUrl: "https://deskfleet.dev/terms",
    privacyTermsUrl: "https://deskfleet.dev/privacy",
  }
  let registrationEnabled = true
  let captchaEnabled = false
  let turn: TurnSettings = { urls: ["turn:turn.example.com:3478?transport=udp"], allowTeamServers: true }
  let cloudflareTurn = { enabled: false, accountId: "", keyId: "", apiTokenConfigured: false, analyticsTokenConfigured: false }
  let teamTurn: TeamTurnSettings = { availability: "available", urls: [], secretConfigured: false }
  let enrollment: LocalEnrollment = {
    configured: true,
    connected: true,
    revoked: false,
    serverUrl: "https://fleet.deskfleet.dev",
    machineId: "machine-1",
    teamId: "team-1",
    identity: { originId: "origin-1", machineId: "local-1" },
    machineName: "MacBook Pro (Studio)",
  }
  const teams = structuredClone(storyTeams)
  const members = structuredClone(storyMembers)
  const machines = structuredClone(storyMachines)
  const mcpServers = structuredClone(storyMcpServers)
  const schedules = structuredClone(storySchedules)
  let trialSettings = { trialDays: 7 }

  return {
    status: async () => ({
      serverUrl: "https://fleet.deskfleet.dev",
      siteAdmin: true,
      user: { id: "user-1", name: "Ada Lovelace", email: "ada@deskfleet.dev" },
    }),
    login: async () => {},
    logout: async () => {},
    updateTelemetryConsent: async () => {},
    openAccountSettings: async () => {},
    githubSettings: async () => ({ configured: false, manageUrl: null, authorized: false, login: null, actAsYou: false }),
    githubPullRequest: async () => ({ pullRequest: null }),
    githubRepositoryItems: async () => ({ items: [], nextCursor: null }),
    promptSnippets: async () => ({ snippets: [], revision: 0, updatedAt: null }),
    updatePromptSnippets: async (snippets, expectedRevision) => ({ snippets, revision: expectedRevision + 1, updatedAt: "2026-12-19T00:00:00.000Z" }),
    search: async () => ({ results: [] }),
    scheduleSnapshot: async () => ({ tasks: structuredClone(schedules), lastObservedAt: "2026-10-31T12:00:00Z" }),
    manageGithub: async () => {},
    authorizeGithubApp: async () => {},
    setGithubActAsYou: async actAsYou => ({ configured: true, manageUrl: "https://github.com/apps/deskfleet/installations/new", authorized: true, login: "octocat", actAsYou }),
    billing: async () => structuredClone(storyBilling),
    checkout: async () => {},
    billingPortal: async () => {},
    site: async () => ({ ...site }),
    siteSettings: async () => ({ ...site }),
    usageTrends: async period => ({
      period, timeZone: "UTC", from: "2026-10-16T00:00:00Z", to: "2026-11-14T12:00:00Z", generatedAt: "2026-11-14T12:00:00Z",
      relayHistoryIncomplete: false, totals: { users: 2, teams: teams.length, machines: machines.length, sessions: 0 }, buckets: [],
    }),
    updateSiteSettings: async (next: SiteSettings) => {
      site = { ...next }
      return { ...site }
    },
    turnSettings: async () => ({ ...turn, urls: [...turn.urls] }),
    creditRates: async () => ({ ...rates }),
    updateCreditRates: async next => { rates = { ...next }; return { ...rates } },
    trialSettings: async () => ({ ...trialSettings }),
    updateTrialSettings: async next => { trialSettings = { ...next }; return { ...trialSettings } },
    planQuotas: async () => planQuotas.map(row => ({ ...row })),
    updatePlanQuota: async (plan, limits) => {
      const updated = { plan, ...limits }
      planQuotas = planQuotas.map(row => row.plan === plan ? updated : row)
      return updated
    },
    updateTurnSettings: async next => {
      turn = { ...next, urls: [...next.urls] }
      return { ...turn, urls: [...turn.urls] }
    },
    cloudflareTurnSettings: async () => ({ ...cloudflareTurn }),
    updateCloudflareTurnSettings: async next => {
      cloudflareTurn = {
        enabled: next.enabled, accountId: next.accountId, keyId: next.keyId,
        apiTokenConfigured: next.apiToken === undefined ? cloudflareTurn.apiTokenConfigured : next.apiToken.length > 0,
        analyticsTokenConfigured: next.analyticsToken === undefined ? cloudflareTurn.analyticsTokenConfigured : next.analyticsToken.length > 0,
      }
      return { ...cloudflareTurn }
    },
    billingTeams: async query => {
      const needle = query?.search?.trim().toLocaleLowerCase()
      const all: AdminTeamBilling[] = [
        { id: "team-1", name: "Core Engineering", owner: { id: "user-1", name: "Ada Lovelace", email: "ada@deskfleet.dev" }, billing: structuredClone(storyBilling) },
        { id: "team-2", name: "Design Systems", owner: { id: "user-2", name: "Grace Hopper", email: "grace@deskfleet.dev" }, billing: { ...structuredClone(storyBilling), plan: "free", enterpriseOverride: true } },
      ]
      const teams = all.filter(team => !needle || [team.name, team.owner.name, team.owner.email].some(value => value.toLocaleLowerCase().includes(needle)))
      return { teams, nextCursor: null }
    },
    setManualGrant: async () => {},
    deletionRequests: async () => ({ requests: [], nextCursor: null }),
    reviewDeletionRequest: async () => {},
    registrationPolicy: async () => ({ registrationEnabled, captchaEnabled }),
    updateRegistration: async (enabled: boolean) => { registrationEnabled = enabled },
    updateCaptcha: async (enabled: boolean) => { captchaEnabled = enabled },
    users: async () => [
      { id: "user-1", name: "Ada Lovelace", email: "ada@deskfleet.dev", disabled: false },
      { id: "user-2", name: "Grace Hopper", email: "grace@deskfleet.dev", disabled: false },
      { id: "user-3", name: "Alan Turing", email: "alan@deskfleet.dev", disabled: true },
    ],
    createUser: async (input: { name: string; email: string; password: string }) => ({ id: `user-${input.email}`, name: input.name, email: input.email, disabled: false }),
    disableUser: async () => {},
    sendEmailCode: async () => ({ challengeId: "challenge", expiresIn: 600, retryAfter: 60 }),
    verifyEmailCode: async () => {},
    authenticationMethods: async () => ({ password: true, passkey: false }),
    reauthenticate: async () => {},
    teams: async () => structuredClone(teams),
    createTeam: async (name: string) => {
      const created: Team = { id: `team-${teams.length + 1}`, name, role: "owner" }
      teams.push(created)
      return created
    },
    members: async () => structuredClone(members),
    teamUsage: async () => ({ relayedBytes: "3221225472", activeSessionCount: 8, memberCount: members.length }),
    superAgentAvailability: async () => ({ enabled: false }),
    superAgentConfig: async () => ({ mode: "hosted", hostedConfigured: true, canConfigure: true, byoa: null }),
    updateSuperAgentConfig: async (_teamId, update) => ({
      mode: update.mode,
      hostedConfigured: true,
      canConfigure: true,
      byoa: update.byoa ? {
        machineId: update.byoa.machineId,
        machineName: machines.find(m => m.id === update.byoa!.machineId)?.name ?? update.byoa.machineId,
        machineOnline: true,
        providerId: update.byoa.providerId,
        providerName: update.byoa.providerName ?? null,
        cwd: update.byoa.cwd ?? null,
        yolo: !!update.byoa.yolo,
      } : null,
    }),
    superAgentSessions: async () => [],
    superAgentConclusions: async () => [],
    superAgentMemory: async () => ({ notes: [], history: [], suggestions: [] }),
    editSuperAgentMemory: async () => ({ ok: true, status: "saved" }),
    stopSuperAgentWork: async () => undefined,
    superAgentWork: async () => [],
    archiveSuperAgentSession: async () => {},
    restoreSuperAgentSession: async () => {},
    deleteSuperAgentSession: async () => {},
    registerSuperAgentMachineSession: async (_teamId, input) => ({
      sessionId: input.sessionId,
      title: input.title ?? null,
      lastActiveAt: input.lastActiveAt ?? Date.now(),
      engine: "byoa",
      machineId: input.machineId,
      machineName: machines.find(m => m.id === input.machineId)?.name ?? input.machineId,
      providerId: input.providerId,
      providerName: input.providerName ?? null,
    }),
    superAgentUsage: async () => ({
      runtimeConfigured: true, admitted: true, usedCredits: "0", includedCredits: null, usedTokens: 0, includedTokens: null, plan: "selfHosted",
      start: "2026-11-01T00:00:00Z", end: "2026-12-01T00:00:00Z",
    }),
    createSuperAgentSession: async (_teamId, operationId, message) => ({
      sessionId: `wrun_${operationId}`, ...(message === undefined ? {} : { deliveryId: `delivery_${operationId}` }),
    }),
    sendSuperAgentMessage: async (_teamId, sessionId, operationId) => ({ sessionId, deliveryId: `delivery_${operationId}` }),
    cancelSuperAgentTurn: async () => {},
    superAgentHistory: async (_teamId, _sessionId, startIndex) => ({ messages: [], nextIndex: startIndex }),
    teamTurnSettings: async () => structuredClone(teamTurn),
    updateTeamTurnSettings: async (_teamId: string, next: TeamTurnSettingsUpdate) => {
      teamTurn = { ...teamTurn, urls: [...next.urls], secretConfigured: next.urls.length > 0 && (teamTurn.secretConfigured || next.secret !== undefined) }
      return structuredClone(teamTurn)
    },
    aiUsage: async (_teamId: string, query: AiUsageQuery) => ({
      ...structuredClone(storyAiUsage),
      period: query.period ?? storyAiUsage.period,
      timeZone: query.timeZone ?? storyAiUsage.timeZone,
    }),
    aiUsageSessions: async (_teamId: string, query: { date: string; timeZone?: string }): Promise<TeamAiUsageSessions> => ({
      date: query.date,
      timeZone: query.timeZone ?? "UTC",
      truncated: false,
      sessions: [
        {
          sessionId: "sess-1",
          title: "Add Story for UI components",
          machineId: "machine-1",
          machineName: "MacBook Pro (Studio)",
          turnCount: 14,
          reportedTurnCount: 14,
          totalTokens: 420_000,
          inputTokens: 280_000,
          outputTokens: 90_000,
          cachedReadTokens: 40_000,
          cachedWriteTokens: 5_000,
          thoughtTokens: 5_000,
        },
      ],
    }),
    deleteTeam: async (teamId: string) => {
      const index = teams.findIndex(team => team.id === teamId)
      if (index >= 0) teams.splice(index, 1)
    },
    renameTeam: async (teamId: string, name: string) => {
      const found = teams.find(t => t.id === teamId) ?? teams[0]!
      found.name = name
      return { ...found }
    },
    invite: async () => ({ token: "inv_story_demo_998877", expiresAt: "2026-11-05T12:00:00Z" }),
    acceptInvite: async () => teams[0]!,
    setMemberRole: async (_teamId: string, userId: string, role: "admin" | "member") => {
      const m = members.find(item => item.userId === userId)
      if (m) m.role = role
    },
    removeMember: async () => {},
    transferOwnership: async (teamId: string, userId: string) => {
      const found = teams.find(team => team.id === teamId)
      if (found) found.role = "admin"
      for (const member of members) {
        if (member.role === "owner") member.role = "admin"
        if (member.userId === userId) member.role = "owner"
      }
    },
    machines: async () => structuredClone(machines),
    syncWatermarks: async () => ({ machines: machines.map(({ id, name, online }) => ({
      machineId: id, name, online, epoch: "story", cursor: "0", rosterSeq: "0",
    })) }),
    syncChanges: async () => ({ epoch: "story", cursor: "0", through: "0", changes: [] }),
    renameMachine: async (_teamId: string, machineId: string, name: string) => {
      const m = machines.find(item => item.id === machineId) ?? machines[0]!
      m.name = name
      return { ...m }
    },
    removeMachine: async () => {},
    enrollHeadless: async (teamId: string, input: { name: string; originId: string; localMachineId: string }) => {
      const created: Machine = {
        id: `machine-${machines.length + 1}`,
        teamId,
        name: input.name,
        originId: input.originId,
        localMachineId: input.localMachineId,
        online: true,
        capabilities: {},
        lastSeenAt: new Date().toISOString(),
      }
      return { machine: created, token: "df_machine_tok_demo123456" }
    },
    localEnrollment: async () => ({ machineName: enrollment.machineName, registrations: enrollment.configured ? [{ ...enrollment }] : [] }),
    enrollLocal: async (teamId: string, name?: string) => {
      enrollment = { ...enrollment, configured: true, revoked: false, teamId, machineName: name || enrollment.machineName }
      return { ...enrollment }
    },
    catalog: async (_teamId: string, machineId: string) => ({
      machineId,
      snapshot: structuredClone(storyCatalog),
      lastObservedAt: "2026-10-29T14:25:00Z",
      providers: { providers: structuredClone(storyProviders) },
    }),
    sessions: async () => [
      {
        session: storySessionSnapshot.session,
        turns: [{ id: "turn-1", state: "running" }],
        permissions: [{ id: "perm-1", state: "pending", createdAt: "2026-10-29T14:20:00Z" }],
        elicitations: [{ id: "elic-1", state: "pending", createdAt: "2026-10-29T14:21:00Z" }],
      },
    ],
    forceArchiveSession: async (_teamId: string, _machineId: string, sessionId: string) => ({
      sessionId, archiveState: "archived" as const,
    }),
    forceReleaseMachineCapacity: async () => ({ archivedSessionIds: [] as string[], releasedReservations: 0 }),
    session: async () => ({
      snapshot: structuredClone(storySessionSnapshot),
      lastEventSeq: "6",
      lastObservedAt: "2026-10-29T14:25:00Z",
    }),
    events: async () => ({
      events: structuredClone(storySessionEvents),
      lastEventSeq: "6",
    }),
    rpc: async <T = unknown>(_machineId: string, method: string, params: unknown): Promise<T> => {
      if (method === "mcpServerList") {
        const snapshot: McpServerSnapshot = { revision: "story-rev-1", servers: structuredClone(mcpServers) }
        return snapshot as T
      }
      if (method === "mcpServerCreate") {
        const input = (params as { server: McpServerInput }).server
        const created = { ...input, id: `mcp-${mcpServers.length + 1}` } as McpServerConfig
        mcpServers.push(created)
        return created as T
      }
      if (method === "mcpServerUpdate") {
        const { serverId, changes } = params as { serverId: string; changes: McpServerInput }
        const created = { ...changes, id: serverId } as McpServerConfig
        return created as T
      }
      if (method === "mcpServerRemove") return null as T
      if (method === "mcpServerStatus") {
        const serverId = (params as { serverId: string }).serverId
        const server = mcpServers.find(value => value.id === serverId)
        if (!server?.enabled) return { status: "disconnected", tools: [] } as T
        return { status: "connected", tools: [{ name: "read_file", description: "Read a file" }, { name: "search", description: "Search files" }] } as T
      }
      if (method === "scheduleList") return structuredClone(schedules) as T
      if (method === "scheduleCreate") {
        const input = (params as { schedule: ScheduleInput }).schedule
        return { ...storySchedules[0]!, ...input, id: `sched-${schedules.length + 1}` } as T
      }
      if (method === "scheduleUpdate") {
        const { scheduleId, changes } = params as { scheduleId: string; changes: Partial<ScheduleInput> }
        const found = schedules.find(s => s.id === scheduleId) ?? schedules[0]!
        return { ...found, ...changes } as T
      }
      if (method === "scheduleRun") {
        const run: ScheduleRun = {
          id: `run-${Date.now()}`,
          sessionId: "sess-1",
          state: "running",
          scheduledFor: new Date().toISOString(),
          startedAt: new Date().toISOString(),
        }
        return run as T
      }
      if (method === "scheduleDelete") return null as T
      return {} as T
    },
    createPeer: async () => ({
      peerId: "peer-1",
      authorization: {
        peerId: "peer-1",
        transport: "webrtc",
        serverId: "srv-1",
        teamId: "team-1",
        actor: { kind: "user", userId: "user-1", deviceId: "dev-1" },
        targetMachine: { id: "machine-1", originId: "origin-1", localMachineId: "local-1" },
        purpose: "agent",
        actions: [],
        issuedAt: "2026-10-29T14:00:00Z",
        expiresAt: "2026-10-29T16:00:00Z",
        signature: "sig",
      },
      iceServers: [],
    }),
    offerPeer: async () => ({ sdp: "" }),
    startPeer: async () => {},
    candidatePeer: async () => {},
    closePeer: async () => {},
    onEvent: (listener: (event: CentralEvent) => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export function createStoryDesktopApi(): DeskfleetDesktopApi {
  const central = createStoryCentral()
  const subscribe = () => () => {}
  const profiles = structuredClone(storyProviderProfiles)
  let keepAwake = { agent: false, remoteControl: false }
  let privacyScreen = false
  let autoDownloadUpdates = true
  let pauseUpdatesOnMetered = true
  let installUpdatesOnQuit = true
  let launchAtStartup = false
  let hostSettings = applyHostSettingsPatch(defaultHostSettings(), { "worktrees.root": "/Users/ada/.deskfleet/worktrees" })
  const hostSettingsSnapshot = () => ({
    values: structuredClone(hostSettings),
    context: {
      defaultWorktreeRoot: "/Users/ada/.deskfleet/worktrees",
      systemDefaultShell: "/bin/zsh",
      availableShells: [
        { path: "/bin/zsh", label: "zsh (/bin/zsh)" },
        { path: "/bin/bash", label: "bash (/bin/bash)" },
        { path: "/opt/homebrew/bin/fish", label: "fish (/opt/homebrew/bin/fish)" },
      ],
    },
  })
  let notifications = { enabled: true, taskCompleted: true, taskNeedsInput: true }
  let appearance = { ...DEFAULT_APPEARANCE_SETTINGS }

  return {
    platform: "darwin",
    locale: "en-US",
    target: { id: "machine-1", local: true },
    central,
    siteAdministration: central,
    onboarding: {
      get: async () => ({ step: "complete", permissionSteps: ["localNetwork", "fullDiskAccess", "screenCapture", "accessibility"] }),
      permissions: async () => ({
        localNetwork: "attempted",
        screenCapturePermission: { status: "granted" },
        accessibilityPermission: { status: "denied" },
        fullDiskAccessPermission: { status: "granted" },
      }),
      requestPermission: async () => ({
        localNetwork: "attempted",
        screenCapturePermission: { status: "granted" },
        accessibilityPermission: { status: "granted" },
        fullDiskAccessPermission: { status: "granted" },
      }),
      openLocalNetworkSettings: async () => {},
      advancePermission: async () => ({ step: "complete", permissionSteps: [] }),
      advanceAccount: async () => ({ step: "machineControl", permissionSteps: [] }),
      setMachineControlEnabled: async () => ({ step: "complete", permissionSteps: [] }),
    },
    appearance: {
      get: async () => ({ ...appearance }),
      set: async (next) => {
        appearance = { ...next }
        return { ...appearance }
      },
      onChanged: subscribe,
    },
    applications: {
      scan: async () => [
        { id: "vscode", name: "Visual Studio Code", kind: "editor" },
        { id: "cursor", name: "Cursor", kind: "editor" },
        { id: "zed", name: "Zed", kind: "editor" },
        { id: "terminal", name: "Terminal", kind: "terminal" },
        { id: "finder", name: "Finder", kind: "fileManager" },
      ],
      openWorkspace: async () => {},
    },
    updates: {
      get: async () => ({ status: "downloaded", currentVersion: "0.2.0", version: "0.4.2", percent: 100 }),
      check: async () => ({ status: "downloaded", currentVersion: "0.2.0", version: "0.4.2", percent: 100 }),
      install: async () => {},
      onChanged: subscribe,
    },
    settings: {
      getHostSettings: async () => hostSettingsSnapshot(),
      patchHostSettings: async (patch) => {
        hostSettings = applyHostSettingsPatch(hostSettings, patch)
        return hostSettingsSnapshot()
      },
      chooseHostSettingDirectory: async () => "/Users/ada/CustomWorktrees",
      get: async () => ({ enabled: true, status: "running" }),
      setLocalAgentEnabled: async (enabled) => ({ enabled, status: enabled ? "running" : "stopped" }),
      getLaunchAtStartup: async () => ({ available: true, enabled: launchAtStartup }),
      setLaunchAtStartup: async (enabled) => ({ available: true, enabled: (launchAtStartup = enabled) }),
      getKeepAwake: async () => ({ ...keepAwake }),
      setKeepAwake: async (patch) => (keepAwake = { agent: patch.agent ?? keepAwake.agent, remoteControl: patch.remoteControl ?? keepAwake.remoteControl }),
      getPrivacyScreen: async () => ({ enabled: privacyScreen }),
      setPrivacyScreen: async (enabled) => ({ enabled: (privacyScreen = enabled) }),
      getAutoDownloadUpdates: async () => ({ enabled: autoDownloadUpdates, pauseOnMetered: pauseUpdatesOnMetered, installOnQuit: installUpdatesOnQuit, installSource: "desktop_installer" }),
      setAutoDownloadUpdates: async (enabled) => ({ enabled: (autoDownloadUpdates = enabled), pauseOnMetered: pauseUpdatesOnMetered, installOnQuit: installUpdatesOnQuit, installSource: "desktop_installer" }),
      setPauseUpdatesOnMetered: async (enabled) => ({ enabled: autoDownloadUpdates, pauseOnMetered: (pauseUpdatesOnMetered = enabled), installOnQuit: installUpdatesOnQuit, installSource: "desktop_installer" }),
      setInstallUpdatesOnQuit: async (enabled) => ({ enabled: autoDownloadUpdates, pauseOnMetered: pauseUpdatesOnMetered, installOnQuit: (installUpdatesOnQuit = enabled), installSource: "desktop_installer" }),
      getNotifications: async () => ({ ...notifications }),
      setNotifications: async (next) => {
        notifications = { ...next }
        return { ...notifications }
      },
      onChanged: subscribe,
    },
    catalog: {
      list: async () => structuredClone(storyCatalog),
      createWorkspace: async (name: string, directories: CatalogDirectory[]): Promise<CatalogWorkspace> => ({
        id: `ws-${Date.now()}`,
        name,
        worktrees: [{ id: `wt-${Date.now()}`, workspaceId: "ws-new", directories }],
      }),
      updateWorkspace: async (id: string, name: string, directories: CatalogDirectory[]): Promise<CatalogWorkspace> => ({
        id,
        name,
        worktrees: [{ id: `wt-${id}`, workspaceId: id, directories }],
      }),
      deleteWorkspace: async () => {},
      onChanged: subscribe,
    },
    filesystem: {
      listDirectories: async (path = "/workspace") => ({
        path,
        parentPath: path === "/" ? null : "/workspace",
        homePath: "/Users/ada",
        roots: [{ name: "/", path: "/" }, { name: "Home", path: "/Users/ada" }],
        directories: [
          { name: "deskfleet", path: `${path === "/" ? "" : path}/deskfleet`, hidden: false },
          { name: "cloud-api", path: `${path === "/" ? "" : path}/cloud-api`, hidden: false },
          { name: "design-tokens", path: `${path === "/" ? "" : path}/design-tokens`, hidden: false },
          { name: ".config", path: `${path === "/" ? "" : path}/.config`, hidden: true },
        ],
      }),
    },
    files: {
      list: async (_target, path = "/workspace/deskfleet"): Promise<FileListing> => ({
        path,
        parentPath: "/workspace",
        homePath: "/Users/ada",
        roots: [{ name: "/", path: "/" }, { name: "Workspace", path: "/workspace" }],
        entries: structuredClone(storyFileEntries),
      }),
      chooseLocalDirectory: async () => ({
        path: "/Users/ada/Projects",
        parentPath: "/Users/ada",
        homePath: "/Users/ada",
        roots: [{ name: "/", path: "/" }],
        entries: structuredClone(storyFileEntries),
        grantId: "grant-local-1",
      }),
      enqueue: async () => "tr-new",
      enqueueDropped: async () => ["tr-new"],
      transfers: async () => structuredClone(storyFileTransfers),
      cancel: async () => {},
      retry: async () => {},
      onChanged: subscribe,
      resolveResource: async ({ uri }) => ({
        name: uri.split("/").pop() || "resource.ts",
        path: "/workspace/deskfleet/src/resource.ts",
        kind: "file",
        size: 1420,
        modifiedAt: 1_761_739_200_000,
      }),
      readResource: async ({ uri }) => ({
        data: new TextEncoder().encode(`// Sample content for ${uri}\nexport const ready = true\n`),
        name: uri.split("/").pop() || "resource.ts",
        mimeType: "text/plain",
      }),
      saveResource: async () => "/Users/ada/Downloads/resource.ts",
      uploadAttachment: async ({ name, data }) => ({
        path: `/workspace/.deskfleet/uploads/${name}`,
        uri: `file:///workspace/.deskfleet/uploads/${encodeURIComponent(name)}`,
        name,
        size: data?.byteLength ?? 0,
      }),
    },
    providers: {
      list: async () => ({
        revision: "story-rev-1",
        shellEnvironmentDefault: true,
        templates: [...AGENT_PROVIDER_TEMPLATES],
        providers: structuredClone(profiles),
      }),
      display: async () => ({
        revision: "story-rev-1",
        providers: structuredClone(storyProviders),
      }),
      create: async (input) => ({ ...input, id: `prov-${Date.now()}` }),
      discoverMcpServers: async () => ({ supported: true, candidates: [], warnings: [] }),
      discoverWorkspaces: async () => ({
        supported: true,
        candidates: [
          { name: "deskfleet", path: "/workspace/deskfleet", source: "/Users/ada/.codex/config.toml" },
          { name: "team-website", path: "/Users/ada/Projects/team-website", source: "/Users/ada/.codex/config.toml" },
          { name: "design-system", path: "/Users/ada/Projects/design-system", source: "/Users/ada/.codex/config.toml" },
        ],
        warnings: [],
      }),
      update: async (id, changes) => ({ ...(profiles[0]!), ...changes, id }),
      remove: async () => {},
      test: async (provider) => ({ agentName: provider.name }),
      probe: async (provider) => ({
        status: "found",
        binaryPath: provider.binaryPath || `/usr/local/bin/${provider.template}`,
        version: "1.4.0",
        auth: "authenticated",
        installable: true,
        loginAvailable: true,
      }),
      install: async () => ({ id: "term-install", title: "Install Provider", cwd: "/workspace", cols: 80, rows: 24, status: "running" }),
      login: async () => ({ id: "term-login", title: "Provider Login", cwd: "/workspace", cols: 80, rows: 24, status: "running" }),
      onChanged: subscribe,
    },
    agent: {
      offer: async () => ({ sdp: "" }),
      candidate: async () => {},
      close: async () => {},
      onEvent: subscribe,
    },
    terminal: {
      list: async () => [
        { id: "term-1", title: "zsh — deskfleet", cwd: "/workspace/deskfleet", cols: 100, rows: 30, status: "running", worktreeId: "wt-sess-1" },
        { id: "term-2", title: "pnpm test", cwd: "/workspace/deskfleet", cols: 100, rows: 30, status: "exited", exitCode: 0, worktreeId: "wt-sess-1" },
      ],
      dial: async (opts) => ({
        id: opts.terminalId,
        title: "zsh",
        cwd: "/workspace/deskfleet",
        cols: opts.mode === "create" ? (opts.cols ?? 80) : 80,
        rows: opts.mode === "create" ? (opts.rows ?? 24) : 24,
        status: "running",
      }),
      hangup: async () => {},
      onSessionEvent: subscribe,
      offer: async () => ({ sdp: "" }),
      candidate: async () => {},
      close: async () => {},
      onEvent: subscribe,
    },
    desktop: {
      target: async () => ({ id: "machine-1", name: "MacBook Pro (Studio)", online: true, desktop: true }),
      daemonVersion: async () => "0.34.0",
      capabilities: async () => ({
        displays: [
          { id: 1, width: 1728, height: 1117, refreshRateHz: 120, codecs: ["h264", "av1"] },
          { id: 2, width: 2560, height: 1440, refreshRateHz: 60, codecs: ["h264", "av1"] },
        ],
        audio: true,
      }),
      offer: async () => ({ sdp: "" }),
      candidate: async () => {},
      start: async () => {},
      close: async () => {},
      onEvent: subscribe,
    },
    system: {
      status: async () => ({ ...storySystemStatus, sampledAt: Date.now() }),
    },
  }
}

export function createStoryRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "new-session", component: { template: "<div />" } },
      { path: "/search", name: "search", component: { template: "<div />" } },
      { path: "/super-agent", name: "super-agent", component: { template: "<div />" } },
      { path: "/workspaces/:workspaceId?/agent", name: "workspace-agent", component: { template: "<div />" }, props: true },
      { path: "/desktops", name: "remote-desktops", component: { template: "<div />" } },
      { path: "/admin", name: "site-admin", component: { template: "<div />" } },
      { path: "/schedules/:scheduleId?", name: "schedules", component: { template: "<div />" }, props: true },
      { path: "/worktrees/:worktreeId", name: "worktree", component: { template: "<div />" }, props: true },
      { path: "/sessions/archived", name: "archived-sessions", component: { template: "<div />" } },
      { path: "/sessions/:sessionId", name: "session", component: { template: "<div />" }, props: true },
      { path: "/machines/:machineId/control", name: "machine-control", component: { template: "<div />" }, props: true },
      { path: "/machines/:machineId/terminals", name: "machine-terminals", component: { template: "<div />" }, props: true },
      { path: "/machines/:machineId/desktop", name: "machine-desktop", component: { template: "<div />" }, props: true },
      { path: "/terminals/:terminalId", name: "terminal", component: { template: "<div />" }, props: true },
      { path: "/settings", name: "settings", component: { template: "<div />" } },
      { path: "/settings/preferences", name: "settings-preferences", component: { template: "<div />" } },
      { path: "/settings/worktrees", name: "settings-worktrees", component: { template: "<div />" } },
      { path: "/settings/appearance", name: "settings-appearance", component: { template: "<div />" } },
      { path: "/settings/notifications", name: "settings-notifications", component: { template: "<div />" } },
      { path: "/settings/permissions", name: "settings-permissions", component: { template: "<div />" } },
      { path: "/settings/about", name: "settings-about", component: { template: "<div />" } },
      {
        path: "/settings/developer",
        children: [
          { path: "", name: "settings-developer", component: { template: "<div />" } },
          { path: "nat", name: "settings-developer-nat", component: { template: "<div />" } },
        ],
      },
      { path: "/settings/agents", name: "settings-agents", component: { template: "<div />" } },
      { path: "/settings/mcp-servers", name: "settings-mcp-servers", component: { template: "<div />" } },
      { path: "/team/settings", name: "team-settings", component: { template: "<div />" } },
      { path: "/team/settings/general", name: "team-settings-general", component: { template: "<div />" } },
      { path: "/team/settings/plans", name: "team-settings-plans", component: { template: "<div />" } },
      { path: "/team/settings/ai-usage", name: "team-settings-ai-usage", component: { template: "<div />" } },
      { path: "/:pathMatch(.*)*", redirect: "/" },
    ],
  })
}

export function createSeededStoryState() {
  const api = createStoryDesktopApi()
  configureClient(api)

  const pinia = createPinia()
  const appearance = useAppearanceStore(pinia)
  appearance.ready = true

  const providers = useProvidersStore(pinia)
  providers.providers = structuredClone(storyProviders)
  providers.selectedId = "claude-code"
  providers.ready = true
  providers.loaded = true
  providers.refresh = async () => {}

  const agents = useAgentSessionsStore(pinia)
  agents.state = "connected"
  agents.sessions = {
    "sess-1": structuredClone(storySessionSnapshot.session),
    "sess-2": structuredClone(storyArchivedSessionRecord),
  }
  agents.views = {
    "sess-1": {
      snapshot: structuredClone(storySessionSnapshot),
      events: structuredClone(storySessionEvents),
      loading: false,
      error: null,
      historySeq: "6",
      snapshotSeq: "6",
    },
  }
  agents.configurations = {
    "sess-1": makeConfiguration("claude-code"),
  }
  agents.refresh = async () => {}
  agents.open = async () => {}
  agents.agentConfiguration = async (params) => makeConfiguration(params.provider)
  agents.agentUsage = async () => [
    { id: "five_hour", label: "5-hour limit", remaining: 0.78, resetsAt: "2026-11-12T18:00:00Z" },
    { id: "seven_day", label: "Weekly · all models", remaining: 0.54, resetsAt: "2026-11-18T00:00:00Z" },
  ]
  agents.sessionConfiguration = async (id) => agents.configurations[id] ?? makeConfiguration("claude-code")
  agents.configureSession = async (id, choices) => {
    const cfg = makeConfiguration(agents.sessions[id]?.provider ?? "claude-code")
    if (choices.model && cfg.models) cfg.models.currentValue = choices.model
    if (choices.reasoningEffort && cfg.reasoningEfforts) cfg.reasoningEfforts.currentValue = choices.reasoningEffort
    if (choices.mode && cfg.modes) cfg.modes.currentValue = choices.mode
    agents.configurations[id] = cfg
    return cfg
  }
  agents.gitBranches = async (workspaceId) => ({
    workspaceId,
    currentBranch: "main",
    branches: ["main", "develop", "feat/story-components", "fix/terminal-resize"],
  })
  agents.prepareGit = async (workspaceId, context, confirmationToken) => ({
    workspaceId, context,
    status: context === "directory" && !confirmationToken ? "confirmation_required" : "ready",
    repositories: [{ root: "/workspace/deskfleet", branch: "main", changes: context === "directory" && !confirmationToken ? ["src/app.ts", "README.md"] : [] }],
    ...(context === "directory" && !confirmationToken ? { confirmationToken: "story-changes" } : {}),
    ...(context === "worktree" ? { baseRevisions: [{ path: "/workspace/deskfleet", revision: "a".repeat(40) }] } : {}),
  })
  agents.gitStatus = async (sessionId) => ({
    sessionId,
    repositories: [
      {
        id: "repo-1",
        root: "/workspace/deskfleet",
        branch: "feat/story-components",
        head: "a1b2c3d",
        changes: [
          { path: "packages/components/src/components/common/UiButton.vue", kind: "unstaged", status: "modified", additions: 12, deletions: 2 },
          { path: "packages/components/histoire.config.ts", kind: "staged", status: "added", additions: 28, deletions: 0 },
          { path: "packages/components/src/old-helper.ts", kind: "unstaged", status: "deleted", additions: 0, deletions: 45 },
        ],
      },
    ],
    directories: [{ path: "/workspace/deskfleet", repositoryId: "repo-1" }],
  })
  agents.gitDiff = async (request) => ({
    ...request,
    patch: request.ignoreWhitespace ? storyPatch : `${storyPatch}\n${storyWhitespaceHunk}`,
    binary: false,
    truncated: false,
    ...(request.includeContext
      ? { oldContent: `${storyBeforeLines.join("\n")}\n`, newContent: `${storyAfterLines.join("\n")}\n` }
      : {}),
  })
  agents.watchGit = async () => () => {}
  agents.composerReferences = async () => ({
    items: [
      {
        reference: {
          kind: "file",
          originId: "origin-1",
          workspaceId: "ws-1",
          directoryIndex: 0,
          sourceDirectory: "/workspace/deskfleet",
          relativePath: "packages/components/src/components/common/UiButton.vue",
        },
        name: "UiButton.vue",
        description: "packages/components/src/components/common/UiButton.vue",
      },
      {
        reference: {
          kind: "file",
          originId: "origin-1",
          workspaceId: "ws-1",
          directoryIndex: 0,
          sourceDirectory: "/workspace/deskfleet",
          relativePath: "packages/components/src/components/session/AgentConversation.vue",
        },
        name: "AgentConversation.vue",
        description: "packages/components/src/components/session/AgentConversation.vue",
      },
    ],
    truncated: false,
  })

  const terminals = useTerminalsStore(pinia)
  terminals.sessions = [
    { id: "term-1", title: "zsh — deskfleet", cwd: "/workspace/deskfleet", cols: 100, rows: 30, status: "running", worktreeId: "wt-sess-1" },
    { id: "term-2", title: "pnpm test", cwd: "/workspace/deskfleet", cols: 100, rows: 30, status: "exited", exitCode: 0, worktreeId: "wt-sess-1" },
  ]
  terminals.selected = { "wt-sess-1": "term-1" }
  terminals.refresh = async () => {}

  const fleet = useFleetStore(pinia)
  fleet.catalog = structuredClone(storyCatalog)
  fleet.localDesktopTarget = { id: "machine-1", name: "MacBook Pro (Studio)", online: true, desktop: true }
  fleet.catalogReady = true
  fleet.targetWorkspaceId = "ws-1"
  fleet.refreshLocal = async () => {}
  fleet.refreshLocalCatalog = async () => {}
  fleet.refreshLocalDesktop = async () => fleet.localDesktopTarget

  const layout = useLayoutStore(pinia)
  layout.sidebarOpen = true

  const pinned = usePinnedSessionsStore(pinia)
  pinned.pin("machine-1", "sess-1", "Add Story for UI components")

  const accountSession: AccountSession = createAccountSession(api.central!)
  accountSession.ready.value = true
  accountSession.account.value = {
    serverUrl: "https://fleet.deskfleet.dev",
    siteAdmin: true,
    user: { id: "user-1", name: "Ada Lovelace", email: "ada@deskfleet.dev" },
  }
  accountSession.site.value = {
    siteName: "DeskFleet Cloud",
    announcement: "Scheduled maintenance on Sunday 02:00 UTC.",
    allowTeamCreation: true,
    telemetryEnabled: false,
    termsOfServiceUrl: "https://deskfleet.dev/terms",
    privacyTermsUrl: "https://deskfleet.dev/privacy",
  }
  accountSession.teams.value = structuredClone(storyTeams)
  accountSession.teamId.value = "team-1"
  accountSession.members.value = structuredClone(storyMembers)
  accountSession.machines.value = structuredClone(storyMachines)
  accountSession.machineId.value = "machine-1"
  accountSession.localStatus.value = { machineName: "MacBook Pro (Studio)", registrations: [{
    configured: true,
    connected: true,
    revoked: false,
    serverUrl: "https://fleet.deskfleet.dev",
    machineId: "machine-1",
    teamId: "team-1",
    identity: { originId: "origin-1", machineId: "local-1" },
    machineName: "MacBook Pro (Studio)",
  }]}

  const resourceContext: ComputedRef<AgentResourceContext | undefined> = computed(() => ({
    target: { kind: "machine", machineId: "machine-1", teamId: "team-1" },
    sessionId: "sess-1",
    roots: ["/workspace/deskfleet"],
  }))

  return {
    api,
    pinia,
    appearance,
    accountSession,
    resourceContext,
    provideMap: {
      [accountSessionKey as symbol]: accountSession,
      [appearanceStoreKey as symbol]: appearance,
      [agentResourceContextKey as symbol]: resourceContext,
    },
  }
}
