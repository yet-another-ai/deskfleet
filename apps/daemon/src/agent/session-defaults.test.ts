import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgentActor } from "@deskfleet/protocol/agent"
import type { AgentConfiguration } from "@deskfleet/protocol/agent-configuration"
import type { SuperCoordinatorOptions } from "@deskfleet/protocol/super-agent"
import {
  evaluateSessionDefaultsSnapshot,
  resolveCreationDefaults,
  resolveDefaultCoordinator,
  resolveDefaultExecutorProvider,
  SessionDefaultsStore,
  updateSessionDefaults,
  type SessionDefaultsCapabilityDeps,
} from "./session-defaults.ts"

const alice: AgentActor = { kind: "user", userId: "user-alice", deviceId: "device-1" }
const bob: AgentActor = { kind: "user", userId: "user-bob", deviceId: "device-2" }

function mockConfig(provider: string, overrides: Partial<AgentConfiguration> = {}): AgentConfiguration {
  return {
    provider: { id: provider, name: provider },
    models: {
      id: "model",
      currentValue: provider === "codex" ? "gpt-5.4" : "claude-sonnet-4-6",
      options: provider === "codex"
        ? [{ id: "gpt-5.4", name: "GPT-5.4" }, { id: "o3", name: "o3" }]
        : [{ id: "claude-sonnet-4-6", name: "Sonnet" }, { id: "claude-opus-4-6", name: "Opus" }],
    },
    reasoningEfforts: {
      id: "reasoning_effort",
      currentValue: "medium",
      options: [{ id: "low", name: "Low" }, { id: "medium", name: "Medium" }, { id: "high", name: "High" }],
    },
    modes: {
      id: "mode",
      currentValue: "auto",
      options: provider === "codex"
        ? [{ id: "read-only", name: "Read Only" }, { id: "auto", name: "Auto" }, { id: "full-access", name: "Full Access" }]
        : [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }, { id: "acceptEdits", name: "Accept Edits" }],
    },
    ...overrides,
  }
}

function mockCoordinatorOptions(provider: string): SuperCoordinatorOptions {
  if (provider === "claude-code") {
    return {
      models: [{ id: "claude-sonnet-4-6", name: "Sonnet", reasoningEfforts: ["low", "medium"] }],
      defaultModel: "claude-sonnet-4-6",
      defaultReasoningEfforts: ["low", "medium"],
    }
  }
  return {
    models: [{ id: "gpt-5.4", name: "GPT-5.4", reasoningEfforts: ["low", "high"] }],
    defaultModel: "gpt-5.4",
    defaultReasoningEfforts: ["low", "high"],
  }
}

function makeDeps(options: {
  providers?: { id: string; name: string; template?: string }[]
  configs?: Record<string, AgentConfiguration | null>
  authorize?: (actor: AgentActor) => Promise<AgentActor>
} = {}): SessionDefaultsCapabilityDeps {
  const providers = options.providers ?? [
    { id: "codex", name: "Codex", template: "codex" },
    { id: "claude-code", name: "Claude Code", template: "claude-code" },
  ]
  return {
    providers: () => providers,
    coordinatorOptions: async id => mockCoordinatorOptions(id),
    agentConfiguration: async params => {
      if (options.configs && Object.hasOwn(options.configs, params.provider)) {
        return options.configs[params.provider] ?? null
      }
      return mockConfig(params.provider)
    },
    authorize: options.authorize,
  }
}

test("SessionDefaultsStore persists per-user defaults and survives reload in isolated temp dir", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deskfleet-session-defaults-"))
  try {
    const store = new SessionDefaultsStore(dir)
    await store.init()
    const deps = makeDeps()

    const saved = await updateSessionDefaults(store, {
      coordinator: { provider: "claude-code", model: "claude-sonnet-4-6", reasoningEffort: "low" },
      executor: { provider: "codex", model: "o3", reasoningEffort: "high" },
      permissionMode: { provider: "codex", mode: "read-only" },
      toolApproval: "auto",
      confirmAutoApprove: true,
    }, deps, alice)

    assert.deepEqual(saved.defaults, {
      coordinator: { provider: "claude-code", model: "claude-sonnet-4-6", reasoningEffort: "low" },
      executor: { provider: "codex", model: "o3", reasoningEffort: "high" },
      permissionMode: { provider: "codex", mode: "read-only" },
      toolApproval: "auto",
    })
    assert.deepEqual(saved.validation, { coordinator: true, executor: true, permissionMode: true, toolApproval: true })

    // Reload from disk in a fresh store instance.
    const reloaded = new SessionDefaultsStore(dir)
    await reloaded.init()
    const snapshot = await evaluateSessionDefaultsSnapshot(reloaded.get(alice), deps, alice)
    assert.deepEqual(snapshot.defaults, saved.defaults)
    assert.deepEqual(snapshot.validation, saved.validation)

    // User isolation: Bob must remain completely unconfigured.
    const bobSnapshot = await evaluateSessionDefaultsSnapshot(reloaded.get(bob), deps, bob)
    assert.deepEqual(bobSnapshot.defaults, {})
    assert.equal(resolveDefaultExecutorProvider(reloaded.get(bob), deps.providers()), undefined)
    assert.equal(resolveDefaultCoordinator(reloaded.get(bob), deps.providers()), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("updateSessionDefaults enforces authorization, confirmation, and live capability validation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deskfleet-session-defaults-"))
  try {
    const store = new SessionDefaultsStore(dir)
    await store.init()
    let authCalls = 0
    const deps = makeDeps({
      authorize: async actor => { authCalls++; return actor },
    })

    await assert.rejects(
      () => updateSessionDefaults(store, { toolApproval: "auto" }, deps, alice),
      /Explicit confirmation is required/u,
    )
    await assert.rejects(
      () => updateSessionDefaults(store, { permissionMode: { provider: "codex", mode: "nonexistent" } }, deps, alice),
      /does not offer this permission mode/u,
    )
    assert.equal(authCalls, 1)

    await assert.rejects(
      () => updateSessionDefaults(store, { coordinator: { provider: "claude-code", model: "missing-model" } }, deps, alice),
      /does not offer this model/u,
    )
    await assert.rejects(
      () => updateSessionDefaults(store, { executor: { provider: "codex", model: "missing-model" } }, deps, alice),
      /does not offer this model/u,
    )

    // Independent category updates preserve previous categories.
    await updateSessionDefaults(store, { coordinator: { provider: "claude-code", model: "claude-sonnet-4-6" } }, deps, alice)
    const afterExecutor = await updateSessionDefaults(store, { executor: { provider: "codex", model: "o3" } }, deps, alice)
    assert.equal(afterExecutor.defaults.coordinator?.provider, "claude-code")
    assert.equal(afterExecutor.defaults.executor?.provider, "codex")
    assert.equal(afterExecutor.defaults.executor?.model, "o3")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("resolveCreationDefaults applies defaults, honors explicit overrides, and preserves unconfigured behavior", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deskfleet-session-defaults-"))
  try {
    const store = new SessionDefaultsStore(dir)
    await store.init()
    let configReads = 0
    const deps = makeDeps()
    const countingDeps: SessionDefaultsCapabilityDeps = {
      ...deps,
      agentConfiguration: async (params, actor) => { configReads++; return deps.agentConfiguration(params, actor) },
    }

    // Unconfigured: preserves exact original behavior with zero extra capability probes.
    const unconfigured = await resolveCreationDefaults(store.get(alice), { provider: "codex" }, countingDeps, alice)
    assert.deepEqual(unconfigured, { selection: {}, yolo: false })
    assert.equal(configReads, 0)

    await updateSessionDefaults(store, {
      executor: { provider: "codex", model: "o3", reasoningEffort: "high" },
      permissionMode: { provider: "codex", mode: "read-only" },
      toolApproval: "auto",
      confirmAutoApprove: true,
    }, deps, alice)

    // Default applied when omitted.
    const applied = await resolveCreationDefaults(store.get(alice), { provider: "codex" }, deps, alice)
    assert.deepEqual(applied, {
      selection: { model: "o3", reasoningEffort: "high", mode: "read-only" },
      yolo: true,
    })

    // Single-creation explicit overrides take precedence (including explicit yolo: false!).
    const overridden = await resolveCreationDefaults(store.get(alice), {
      provider: "codex",
      model: "gpt-5.4",
      mode: "auto",
      yolo: false,
    }, deps, alice)
    assert.deepEqual(overridden, {
      selection: { model: "gpt-5.4", mode: "auto" },
      yolo: false,
    })

    // Read-only investigations keep model/effort/yolo defaults but leave mode unset
    // so AgentRuntime.selectReadOnlyMode can clamp from the live catalog.
    const readOnly = await resolveCreationDefaults(store.get(alice), {
      provider: "codex",
      readOnly: true,
    }, deps, alice)
    assert.deepEqual(readOnly, {
      selection: { model: "o3", reasoningEffort: "high" },
      yolo: true,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("stale or corrupted configuration fails closed and never silently elevates tool approval", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deskfleet-session-defaults-"))
  try {
    const store = new SessionDefaultsStore(dir)
    await store.init()
    const deps = makeDeps()

    await updateSessionDefaults(store, {
      executor: { provider: "codex", model: "o3", reasoningEffort: "high" },
      permissionMode: { provider: "codex", mode: "read-only" },
      toolApproval: "auto",
      confirmAutoApprove: true,
    }, deps, alice)

    // Case 1: Provider stops offering the saved permission mode ("read-only" removed).
    const reducedDeps = makeDeps({
      configs: {
        codex: mockConfig("codex", {
          modes: { id: "mode", currentValue: "full-access", options: [{ id: "full-access", name: "Full Access" }] },
        }),
      },
    })
    const staleEval = await evaluateSessionDefaultsSnapshot(store.get(alice), reducedDeps, alice)
    assert.equal(staleEval.validation.permissionMode, false)
    assert.equal(staleEval.validation.toolApproval, false)

    const resolvedStaleMode = await resolveCreationDefaults(store.get(alice), { provider: "codex" }, reducedDeps, alice)
    assert.equal(resolvedStaleMode.selection.mode, undefined)
    assert.equal(resolvedStaleMode.yolo, false, "must fail closed instead of auto-approving under broader default mode")

    // Case 2: Configured default executor provider was removed.
    const removedProviderDeps = makeDeps({
      providers: [{ id: "claude-code", name: "Claude Code", template: "claude-code" }],
    })
    const resolvedRemoved = await resolveCreationDefaults(store.get(alice), { provider: "claude-code" }, removedProviderDeps, alice)
    assert.equal(resolvedRemoved.yolo, false, "must fail closed when configured executor/permission provider was removed")

    // Case 3: Creating on a different provider when permissionMode restricts codex -> fails closed on yolo.
    const resolvedOtherProvider = await resolveCreationDefaults(store.get(alice), { provider: "claude-code" }, deps, alice)
    assert.equal(resolvedOtherProvider.selection.mode, undefined)
    assert.equal(resolvedOtherProvider.yolo, false, "must not auto-approve on another provider without matching permission mode")

    // Case 4: Corrupted JSON file on disk -> fails closed on reload, never crashes or elevates.
    await writeFile(store.path, "{not valid json", "utf8")
    const corruptStore = new SessionDefaultsStore(dir)
    await corruptStore.init()
    const corruptEval = await evaluateSessionDefaultsSnapshot(corruptStore.get(alice), deps, alice)
    assert.equal(corruptEval.validation.toolApproval, false)
    const resolvedCorrupt = await resolveCreationDefaults(corruptStore.get(alice), { provider: "codex" }, deps, alice)
    assert.deepEqual(resolvedCorrupt, { selection: {}, yolo: false })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
