import type { SuperAgentMemory, SuperAgentMemoryEdit, SuperAgentMemoryResult } from "./super-agent-memory.ts"
import type { StopSuperAgentWork } from "./super-agent.ts"
import type { ManagementMethod, ManagementMethods } from "@deskfleet/protocol/management"
import type { RelayDeniedReason } from "./relay.ts"
import type { PeerTelemetryEvent } from "./peer-telemetry.ts"
import type { ProviderDisplaySnapshot } from "./providers.ts"
import type { BillingPlan, CheckoutRequest, CreditRates, HostedPlan, PlanQuota, TeamBilling, TrialSettings, AdminTeamBillingPage, AdminTeamBillingQuery } from "./billing.ts"
import type { AccountDeletionRequestPage, AccountDeletionRequestQuery } from "./account-deletion.ts"
import type { AiUsageQuery, TeamAiUsage, TeamAiUsageSessions } from "./ai-usage.ts"
import type { RegisterSuperAgentMachineSessionInput, SuperAgentConclusion, SuperAgentWork, SuperAgentConfig, SuperAgentConfigUpdate, SuperAgentHistory, SuperAgentMessageContent, SuperAgentSession, SuperAgentUsage } from "./super-agent.ts"
import type { SiteUsagePeriod, SiteUsageTrends } from "./site-usage.ts"
import type { ScheduleSnapshot, SearchPage, SearchQuery } from "./search.ts"
import type { CatalogSnapshot } from "./catalog.ts"
import type { ChangePage, MachineWatermark, SyncPosition } from "./registration-sync.ts"
import type { AgentEvent, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { CentralStatus, HostCentralStatus } from "@deskfleet/protocol/central"
import type { DesktopEvent, DesktopStart, IceCandidate, VideoCodec } from "./desktop-media.ts"
import type { NotificationSettings } from "./settings.ts"
import type { User, Team as WireTeam, Machine as WireMachine, PeerAuthorization, ControlMessage, SiteSettings, TelemetryConsentUpdate, TurnSettings, CloudflareTurnSettings, CloudflareTurnSettingsUpdate, TeamTurnSettings, TeamTurnSettingsUpdate } from "@deskfleet/protocol/generated/central-control"

export type PushChannel = "apns" | "fcm"
export interface PushSubscriptionInput {
  channel: PushChannel
  token: string
  locale: string
  settings: NotificationSettings
}

export type AccountUser = Omit<User, "email"> & { email?: User["email"] }
export interface GithubAppSettings { configured: boolean; webhooksConfigured?: boolean; manageUrl: string | null; authorized: boolean; login: string | null; actAsYou: boolean }
export interface GithubPullRequestQuery { owner: string; repo: string; branch: string; headOwner?: string }
export interface GithubPullRequest { number: number; title: string; url: string; state: "draft" | "open" | "merged" | "closed" }
export interface GithubRepositoryItem {
  kind: "issue" | "pullRequest"
  state: "open" | "closed" | "merged"
  repository: string
  number: number
  title: string
  url: string
  body: string
}
export interface GithubRepositoryItemsQuery {
  owner: string
  repo: string
  kind: GithubRepositoryItem["kind"]
  includeClosed: boolean
  cursor?: string
}
export interface GithubRepositoryItemsPage { items: GithubRepositoryItem[]; nextCursor: string | null }
export interface PromptSnippet { id: string; command: string; description: string; content: string }
export interface PromptSnippetsSnapshot { snippets: PromptSnippet[]; revision: number; updatedAt: string | null }
export interface AccountState { serverUrl: string; user?: AccountUser; siteAdmin: boolean }
export type { SiteSettings, MarketingAttribution, TelemetryConsentUpdate, TurnSettings, CloudflareTurnSettings, CloudflareTurnSettingsUpdate, TeamTurnAvailability, TeamTurnSettings, TeamTurnSettingsUpdate } from "@deskfleet/protocol/generated/central-control"
export type TeamRole = "owner" | "admin" | "member"
export type Team = Omit<WireTeam, "role"> & { role: TeamRole }
export interface TeamMember { userId: string; name: string; email?: string | null; role: TeamRole }
export interface AdminAccount { id: string; name: string; email: string; disabled: boolean }
export interface CreateAccountInput { name: string; email: string; password: string }
export interface TeamUsage { relayedBytes: string; activeSessionCount: number; memberCount: number }
export type Machine = Omit<WireMachine, "capabilities" | "lastSeenAt"> & { capabilities: Record<string, unknown>; lastSeenAt?: WireMachine["lastSeenAt"] }
export type LocalEnrollment = CentralStatus
export type LocalMachineStatus = HostCentralStatus
export interface MachineEnrollmentRequest { name: string; originId: string; localMachineId: string; identityToken: string }
export interface PeerGrant { peerId: string; authorization: PeerAuthorization; iceServers: RTCIceServer[]; relayDeniedReason?: RelayDeniedReason | null }
/** Media preferences only; SDP belongs in the offer body and session IDs stay local. */
export interface PeerOfferOptions { codec?: VideoCodec; audio?: boolean }
/** Capture settings for an already authorized desktop peer. */
export type PeerStartOptions = Omit<DesktopStart, "sessionId">
/** Kept in Electron main; the one-use token binds a grant to a local IPC connection. */
export interface LocalPeerGrant { peerId: string; authorization: PeerAuthorization; token: string }
/** List and notification state without conversation content or request payloads. */
export interface AgentSessionSummary {
  session: AgentSnapshot["session"]
  turns: Array<Pick<AgentSnapshot["turns"][number], "id" | "state" | "endedAt">>
  permissions: Array<Pick<AgentSnapshot["permissions"][number], "id" | "state" | "createdAt"> & { request?: AgentSnapshot["permissions"][number]["request"] }>
  elicitations: Array<Pick<AgentSnapshot["elicitations"][number], "id" | "state" | "createdAt"> & { request?: AgentSnapshot["elicitations"][number]["request"] }>
}
export type CentralEvent =
  | { type: "peerTelemetry"; event: PeerTelemetryEvent }
  | { type: "peerEvent"; peerId: string; event: Omit<DesktopEvent, "sessionId"> }
  | Extract<ControlMessage, { type: "peerRevoked" | "catalogChanged" | "terminalsChanged" | "machinesChanged" | "presence" | "githubPullRequestChanged" }>
  | { type: "connection"; connected: boolean }
  | { type: "accountChanged" }

export type AdminPlanQuota = PlanQuota & { plan: BillingPlan }

/** Site management is available to the Web host, separately from the desktop bridge. */
export interface SiteAdministrationApi {
  creditRates(): Promise<CreditRates>
  updateCreditRates(rates: CreditRates): Promise<CreditRates>
  trialSettings(): Promise<TrialSettings>
  updateTrialSettings(settings: TrialSettings): Promise<TrialSettings>
  planQuotas(): Promise<AdminPlanQuota[]>
  updatePlanQuota(plan: HostedPlan, limits: PlanQuota): Promise<AdminPlanQuota>
  usageTrends(period: SiteUsagePeriod): Promise<SiteUsageTrends>
  siteSettings(): Promise<SiteSettings>
  updateSiteSettings(settings: SiteSettings): Promise<SiteSettings>
  turnSettings(): Promise<TurnSettings>
  updateTurnSettings(settings: TurnSettings): Promise<TurnSettings>
  cloudflareTurnSettings(): Promise<CloudflareTurnSettings>
  updateCloudflareTurnSettings(settings: CloudflareTurnSettingsUpdate): Promise<CloudflareTurnSettings>
  billingTeams(query?: AdminTeamBillingQuery): Promise<AdminTeamBillingPage>
  setManualGrant(teamId: string, plan: HostedPlan | null, expiresAt: number | null, reason: string): Promise<void>
  deletionRequests(query?: AccountDeletionRequestQuery): Promise<AccountDeletionRequestPage>
  reviewDeletionRequest(id: string, approve: boolean, note?: string): Promise<void>
  registrationPolicy(): Promise<import("./account-security.ts").PublicAuthenticationPolicy>
  updateRegistration(enabled: boolean): Promise<void>
  updateCaptcha(enabled: boolean): Promise<void>
  users(query: string): Promise<AdminAccount[]>
  createUser(input: CreateAccountInput): Promise<AdminAccount>
  disableUser(userId: string, disabled: boolean): Promise<void>
  /** Confirms recent authentication with a password, or a Passkey when omitted. */
  reauthenticate(password?: string): Promise<void>
  sendEmailCode(): Promise<{ challengeId: string; expiresIn: number; retryAfter: number }>
  verifyEmailCode(challengeId: string, code: string): Promise<void>
  authenticationMethods(): Promise<import("./account-security.ts").AuthenticationMethods>
}

/** Explicit control-plane operations, shared by browser and the narrow Electron bridge. */
export interface CentralApi {
  superAgentAvailability(teamId: string): Promise<{ enabled: boolean }>
  superAgentConfig(teamId: string): Promise<SuperAgentConfig>
  updateSuperAgentConfig(teamId: string, config: SuperAgentConfigUpdate): Promise<SuperAgentConfig>
  superAgentSessions(teamId: string): Promise<SuperAgentSession[]>
  superAgentConclusions(teamId: string, sessionId: string, machineId?: string): Promise<SuperAgentConclusion[]>
  superAgentMemory(teamId: string): Promise<SuperAgentMemory>
  editSuperAgentMemory(teamId: string, edit: SuperAgentMemoryEdit): Promise<SuperAgentMemoryResult>
  stopSuperAgentWork(teamId: string, sessionId: string, task: StopSuperAgentWork, machineId?: string): Promise<void>
  superAgentWork(teamId: string, sessionId: string, machineId?: string): Promise<SuperAgentWork[]>
  archiveSuperAgentSession(teamId: string, sessionId: string): Promise<void>
  restoreSuperAgentSession(teamId: string, sessionId: string): Promise<void>
  deleteSuperAgentSession(teamId: string, sessionId: string): Promise<void>
  registerSuperAgentMachineSession(teamId: string, session: RegisterSuperAgentMachineSessionInput): Promise<SuperAgentSession>
  superAgentUsage(teamId: string): Promise<SuperAgentUsage>
  createSuperAgentSession(teamId: string, operationId: string, message?: SuperAgentMessageContent): Promise<{ sessionId: string; deliveryId?: string }>
  sendSuperAgentMessage(teamId: string, sessionId: string, operationId: string, message: SuperAgentMessageContent): Promise<{ sessionId: string; deliveryId: string }>
  cancelSuperAgentTurn(teamId: string, sessionId: string, turnId: string): Promise<void>
  superAgentHistory(teamId: string, sessionId: string, startIndex: number, pendingSenders?: SuperAgentHistory["pendingSenders"], previews?: SuperAgentHistory["previews"]): Promise<SuperAgentHistory>
  status(): Promise<AccountState>
  login(): Promise<void>
  logout(): Promise<void>
  openAccountSettings(): Promise<void>
  githubSettings(): Promise<GithubAppSettings>
  manageGithub(): Promise<void>
  authorizeGithubApp(): Promise<void>
  setGithubActAsYou(enabled: boolean): Promise<GithubAppSettings>
  githubPullRequest(query: GithubPullRequestQuery): Promise<{ pullRequest: GithubPullRequest | null }>
  githubRepositoryItems(query: GithubRepositoryItemsQuery): Promise<GithubRepositoryItemsPage>
  promptSnippets(): Promise<PromptSnippetsSnapshot>
  updatePromptSnippets(snippets: PromptSnippet[], expectedRevision: number): Promise<PromptSnippetsSnapshot>
  billing(teamId: string): Promise<TeamBilling>
  checkout(teamId: string, request: CheckoutRequest): Promise<void>
  billingPortal(teamId: string): Promise<void>
  site(): Promise<SiteSettings>
  updateTelemetryConsent(update: TelemetryConsentUpdate): Promise<void>
  teams(): Promise<Team[]>
  createTeam(name: string): Promise<Team>
  /** Permanently deletes the Team and its membership. Owner-only. */
  deleteTeam(teamId: string): Promise<void>
  members(teamId: string): Promise<TeamMember[]>
  teamUsage(teamId: string): Promise<TeamUsage>
  /** Team owners and administrators; the shared secret is write-only. */
  teamTurnSettings(teamId: string): Promise<TeamTurnSettings>
  /** Omit `secret` to keep the stored one; an empty URL list removes the server. */
  updateTeamTurnSettings(teamId: string, settings: TeamTurnSettingsUpdate): Promise<TeamTurnSettings>
  aiUsage(teamId: string, query: AiUsageQuery): Promise<TeamAiUsage>
  aiUsageSessions(teamId: string, query: { date: string; timeZone: string }): Promise<TeamAiUsageSessions>
  search(teamId: string, query: SearchQuery): Promise<SearchPage>
  scheduleSnapshot(teamId: string, machineId: string): Promise<ScheduleSnapshot>
  renameTeam(teamId: string, name: string): Promise<Team>
  invite(teamId: string, email: string, role: "admin" | "member"): Promise<{ token: string; expiresAt: string }>
  acceptInvite(token: string): Promise<Team>
  setMemberRole(teamId: string, userId: string, role: "admin" | "member"): Promise<void>
  removeMember(teamId: string, userId: string): Promise<void>
  transferOwnership(teamId: string, userId: string): Promise<void>
  machines(teamId: string): Promise<Machine[]>
  syncWatermarks(teamId: string): Promise<{ machines: MachineWatermark[] }>
  syncChanges(teamId: string, machineId: string, position?: SyncPosition): Promise<ChangePage>
  /** Any Team member can rename a machine; its daemon's hostname is unchanged. */
  renameMachine(teamId: string, machineId: string, name: string): Promise<Machine>
  /** Administrator removal revokes the machine's credential and its live peers. */
  removeMachine(teamId: string, machineId: string): Promise<void>
  enrollHeadless(teamId: string, machine: MachineEnrollmentRequest): Promise<{ machine: Machine; token: string }>
  localEnrollment?(): Promise<LocalMachineStatus>
  /** The name defaults to this computer's hostname. */
  enrollLocal?(teamId: string, name?: string): Promise<LocalEnrollment>
  catalog(teamId: string, machineId: string): Promise<{ machineId: string; snapshot: CatalogSnapshot; lastObservedAt: string; providers?: ProviderDisplaySnapshot }>
  sessions(teamId: string, machineId: string, sessionId?: string, purpose?: "sidebar" | "notifications"): Promise<AgentSessionSummary[]>
  session(teamId: string, machineId: string, sessionId: string, compact?: boolean): Promise<{ snapshot: AgentSnapshot; lastEventSeq: string; lastObservedAt: string }>
  /** Centrally archive when the owning Machine is offline so Team capacity is not pinned. */
  forceArchiveSession(teamId: string, machineId: string, sessionId: string): Promise<{ sessionId: string; archiveState: "archived" }>
  /** Force-archive every unarchived Session and release stranded reservations on an offline Machine. */
  forceReleaseMachineCapacity(teamId: string, machineId: string): Promise<{ archivedSessionIds: string[]; releasedReservations: number }>
  events(teamId: string, machineId: string, sessionId: string, after: string, limit: number, preview?: boolean, contentPage?: number, tail?: boolean): Promise<{ events: AgentEvent[]; lastEventSeq: string }>
  rpc<M extends ManagementMethod>(teamId: string, machineId: string, method: M, params: ManagementMethods[M]["params"]): Promise<ManagementMethods[M]["result"]>
  createPeer(teamId: string, machineId: string, purpose: "agent" | "terminal" | "desktop" | "files" | "ports" | "mux"): Promise<PeerGrant>
  offerPeer(peerId: string, sdp: string, options?: PeerOfferOptions): Promise<{ sdp: string }>
  startPeer(peerId: string, options: PeerStartOptions): Promise<void>
  candidatePeer(peerId: string, candidate: IceCandidate): Promise<void>
  closePeer(peerId: string): Promise<void>
  savePushSubscription?(subscription: PushSubscriptionInput): Promise<void>
  removePushSubscription?(): Promise<void>
  onEvent(listener: (event: CentralEvent) => void): () => void
}
