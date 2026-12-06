import type { SuperAgentApi } from "@deskfleet/client/desktop-api"
import type { SuperSnapshot } from "@deskfleet/protocol/super-agent"

const emptySnapshot = (workspaceId: string | null = null): SuperSnapshot => ({
  workspaceId,
  provider: "",
  tickets: [],
  messages: [],
})

export function mockSuperAgentApi<T extends Partial<SuperAgentApi>>(overrides: T = {} as T): SuperAgentApi & T {
  const emptyAuth = {
    authorized: false,
    authVersion: 1,
    activeDeviceCount: 0,
    globalDisabled: false,
    devices: [],
    autoEnrollOrdinarySessions: false,
    ordinarySessionRuleMode: "active" as const,
    pendingAuthScheduleCount: 0,
    needsConsent: false,
    subscribedScheduleCount: 0,
    subscribedSessionCount: 0,
    pendingTriageCount: 0,
    takeoverAllSessions: false,
  }
  const base: SuperAgentApi = {
    snapshot: async ({ workspaceId }) => emptySnapshot(workspaceId),
    summary: async () => ({ workspaces: [], generatedAt: "2026-01-01T00:00:00.000Z" }),
    markRead: async ({ workspaceId }) => ({
      workspaceId,
      unread: false,
      working: false,
      saActive: false,
      activeDelegatedSessionIds: [],
      delegatedCompletedSeqs: {},
      lastReadAt: "2026-01-01T00:00:00.000Z",
    }),
    send: async ({ workspaceId }) => emptySnapshot(workspaceId),
    stop: async ({ workspaceId }) => emptySnapshot(workspaceId),
    correct: async ({ workspaceId }) => emptySnapshot(workspaceId),
    linkMessage: async ({ workspaceId }) => emptySnapshot(workspaceId),
    createTicket: async ({ workspaceId }) => emptySnapshot(workspaceId),
    archiveTicket: async ({ workspaceId }) => emptySnapshot(workspaceId),
    archiveFollowUpRun: async ({ workspaceId }) => emptySnapshot(workspaceId),
    settings: async ({ workspaceId }) => emptySnapshot(workspaceId),
    history: async () => ({ links: {} }),
    followUpAuth: async () => ({
      status: "applied",
      authVersion: 1,
      authorized: false,
      activeDeviceCount: 0,
      stoppedAllBackground: true,
      summary: emptyAuth,
    }),
    followUpSources: async ({ workspaceId }) => ({
      workspaceId,
      auth: emptyAuth,
      sources: [],
      adoptableSchedules: [],
      adoptableSessions: [],
    }),
    followUpUpdateSource: async ({ workspaceId, sourceKind, sourceId, enabled, deliveryPolicy }) => ({
      id: `${sourceKind}:${sourceId}`,
      userId: "mock-user",
      workspaceId,
      sourceKind,
      sourceId,
      state: { enabled: enabled ?? false, deliveryPolicy: deliveryPolicy ?? "every_run", ownerUserId: "mock-user" },
      revision: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
    followUpRuns: async () => ({ runs: [] }),
    subscribeFeedback: async ({ workspaceId }) => ({
      initial: {
        subscriptionId: "mock-sub",
        workspaceId,
        cursor: 0,
        previewGeneration: "mock-gen",
        resyncRequired: false,
        events: [],
      },
      unsubscribe: async () => {},
    }),
    feedbackProcess: async ({ workspaceId, sourceMessageId }) => ({
      workspaceId,
      sourceMessageId,
      revision: 0,
      items: [],
      hasMore: false,
    }),
  }
  return { ...base, ...overrides }
}
