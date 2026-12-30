import type { AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { SystemStatus } from "@deskfleet/protocol/system"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import { AgentSessionNotFoundError } from "../agent/store.ts"
import type { MachineOperations } from "../machine/operations.ts"
import { summarizeSessionSnapshot } from "./telemetry.ts"

export function makeTestSystemStatus(overrides: Partial<SystemStatus> = {}): SystemStatus {
  return {
    sampledAt: 1_700_000_000_000,
    cpuUsagePercent: 10,
    memoryUsedBytes: 4_000_000_000,
    memoryTotalBytes: 16_000_000_000,
    swapUsedBytes: 0,
    swapTotalBytes: 0,
    cpuModel: "Test CPU",
    logicalCpuCount: 4,
    os: "linux",
    arch: "x64",
    uptimeSeconds: 1000,
    daemonVersion: "0.0.0-test",
    ...overrides,
  }
}

export function makeTestSessionRecord(
  id: string,
  overrides: Partial<AgentSessionRecord> = {},
): AgentSessionRecord {
  return {
    id,
    provider: "codex",
    title: id,
    context: "directory",
    lifecycle: "ready",
    archiveState: "active",
    lastEventSeq: "1",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  }
}

export function makeTestSnapshot(
  session: AgentSessionRecord | string,
  overrides: Partial<Omit<AgentSnapshot, "session">> = {},
): AgentSnapshot {
  return {
    session: typeof session === "string" ? makeTestSessionRecord(session) : session,
    runs: [],
    inputs: [],
    turns: [],
    permissions: [],
    elicitations: [],
    ...overrides,
  }
}

export interface TestMachineOperationsOptions {
  systemStatus?: () => Promise<SystemStatus>
  terminals?: TerminalSummary[] | { list: () => TerminalSummary[] }
  catalog?: Record<string, unknown>
  providers?: Record<string, unknown>
  setup?: Record<string, unknown>
  mcpServers?: unknown
  agents?: Record<string, unknown>
  handle?: (method: string, ...args: unknown[]) => Promise<unknown>
}

/** Build a typed MachineOperations test fixture with full telemetry/journal defaults so production code needs no test duck-typing. */
export function makeTestOperations(options: TestMachineOperationsOptions = {}): MachineOperations {
  const terminals = Array.isArray(options.terminals)
    ? { list: () => options.terminals as TerminalSummary[] }
    : options.terminals ?? { list: () => [] as TerminalSummary[] }
  const defaultCatalog = {
    native: {
      snapshot: async () => ({
        teamId: "team-1",
        machineId: "m-1",
        machineName: "host",
        workspaces: [],
        sessions: [],
      }),
    },
  }
  const defaultJournal = {
    list: async () => [] as AgentSessionRecord[],
    async telemetry(this: { read(id: string): Promise<AgentSnapshot> }, ids: string[]) {
      const rows: Record<string, ReturnType<typeof summarizeSessionSnapshot>> = {}
      for (const id of ids) {
        try {
          const snapshot = await this.read(id)
          if (snapshot.session.archiveState !== "archived" && snapshot.session.lifecycle !== "deleting") {
            rows[id] = summarizeSessionSnapshot(snapshot)
          }
        } catch (error) {
          if (!(error instanceof AgentSessionNotFoundError)) throw error
        }
      }
      return rows
    },
    read: async (id: string) => {
      throw new AgentSessionNotFoundError(`Agent Session was not found: ${id}`)
    },
    session: async (id: string) => {
      throw new AgentSessionNotFoundError(`Agent Session was not found: ${id}`)
    },
    command: async () => null,
    commands: async () => [],
    commit: async () => [],
    serial: async (_id: string, action: () => Promise<unknown>) => action(),
    event: (sessionId: string, kind: string, payload: unknown) => ({ sessionId, kind, payload }),
  }
  const agents = {
    requireActive: async (id: string) => makeTestSnapshot(id),
    ...(options.agents ?? {}),
    journal: {
      ...defaultJournal,
      ...((options.agents?.journal as Record<string, unknown> | undefined) ?? {}),
    },
  }
  return {
    systemStatus: options.systemStatus ?? (async () => makeTestSystemStatus()),
    terminals,
    providers: options.providers ?? { metadata: () => ({ providers: [] }) },
    catalog: options.catalog ?? defaultCatalog,
    ...(options.setup ? { setup: options.setup } : {}),
    ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
    agents,
    ...(options.handle ? { handle: options.handle } : {}),
  } as unknown as MachineOperations
}
