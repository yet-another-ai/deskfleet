import assert from "node:assert/strict"
import { test } from "node:test"
import type { Invoke } from "../agent/lib/coordinator.ts"
import { resolveTarget } from "../agent/lib/targets.ts"

function host(id: string, name = id, busyScore = 0, allowSessions = true) {
  return { machine: { id, name }, scheduling: { busyScore }, access: { allowSessions } }
}

const project = { id: "repo", name: "Orchard" }
const provider = { id: "codex", name: "Codex" }
const working = { status: "found", auth: "authenticated" }
function catalog(workspaces = [project], providers = [provider]) {
  return { catalog: { workspaces }, providers: { providers }, access: { allowSessions: true } }
}

test("an exact unavailable or denied Machine never falls through to a live partial match", async () => {
  const invoke: Invoke = async method => {
    assert.equal(method, "deskfleet_remote_machines")
    return { machines: [host("1", "Studio 2"), host("2", "Studio 3", 0, false)],
      unavailableMachines: [{ id: "3", name: "Studio", reason: "offline" }] }
  }
  const offline = await resolveTarget(invoke, { machine: " Studio " })
  assert.equal(offline.resolution, "machine_unavailable")
  assert.deepEqual(offline.candidates, [])
  assert.deepEqual(offline.unavailable, [{ id: "3", name: "Studio", reason: "offline" }])
  const denied = await resolveTarget(invoke, { machine: "2" })
  assert.equal(denied.unavailable[0]?.reason, "session_access_denied")
  assert.deepEqual(denied.candidates, [])
})

test("look past four idle hosts for an exact Workspace, then probe just the exact provider", async () => {
  const probes: unknown[] = []
  const result = await resolveTarget(async (method, args) => {
    if (method === "deskfleet_remote_machines") return { machines: Array.from({ length: 5 }, (_, i) => host(String(i), String(i), i)) }
    if (method === "deskfleet_remote_machine") {
      const partial = Array.from({ length: 25 }, (_, i) => ({ id: "project-" + i, name: "Orchard-" + i }))
      return args.machineId === "4"
        ? catalog([...partial, project], [...partial.map(p => ({ ...p, template: "codex" })), provider])
        : catalog(partial)
    }
    probes.push(args)
    if (method === "deskfleet_remote_provider_probe") return working
    assert.equal(method, "deskfleet_remote_agent_usage")
    return [{ remaining: 0.8 }]
  }, { workspace: " orchard ", provider: "codex" })
  assert.equal(result.resolution, "ready")
  assert.deepEqual(result.candidates.map(item => item.machineId), ["4"])
  assert.partialDeepStrictEqual(result.candidates[0], {
    workspaceMatch: "name", providerMatch: "id", workspaces: [{ workspaceId: project.id }],
  })
  assert.deepEqual(probes, Array(2).fill({ machineId: "4", provider: "codex" }))
})

test("a changing host load does not duplicate or skip machines between catalog pages", async () => {
  const seen: unknown[] = []
  let reversed = false
  const invoke: Invoke = async (method, args) => {
    if (method === "deskfleet_remote_machines") {
      const machines = Array.from({ length: 13 }, (_, i) => host(String(i).padStart(2, "0"), "host", reversed ? 13 - i : i))
      return { machines: reversed ? machines.reverse() : machines }
    }
    if (method === "deskfleet_remote_machine") {
      seen.push(args.machineId)
      return catalog(args.machineId === "12" ? [project] : [])
    }
    if (method === "deskfleet_remote_provider_probe") return working
    return []
  }
  const first = await resolveTarget(invoke, { workspace: "repo" })
  assert.equal(first.resolution, "check_next_page")
  assert.equal(first.nextOffset, 12)
  assert.equal(seen.length, 12)
  reversed = true
  const last = await resolveTarget(invoke, { workspace: "repo", offset: first.nextOffset })
  assert.equal(last.nextOffset, undefined)
  assert.equal(last.candidates[0]?.machineId, "12")
  assert.equal(seen.length, 13)
  assert.equal(new Set(seen).size, 13)
})

test("a partial match stays provisional and an exact missing provider cannot be silently substituted", async () => {
  const checked: unknown[] = []
  const invoke: Invoke = async (method, args) => {
    if (method === "deskfleet_remote_machines") return { machines: [host("a", "Studio")] }
    if (method === "deskfleet_remote_machine") return catalog([project], [
      { id: "codex-beta", name: "Codex Beta" }, provider,
    ])
    if (method === "deskfleet_remote_provider_probe") {
      checked.push(args.provider)
      return args.provider === "codex" ? { status: "missing" } : working
    }
    return [{ remaining: 1 }]
  }
  const missing = await resolveTarget(invoke, { provider: "codex" })
  assert.equal(missing.resolution, "install_required")
  assert.deepEqual(checked, ["codex"])
  const partial = await resolveTarget(invoke, { provider: "beta" })
  assert.equal(partial.resolution, "confirm_partial_match")
  assert.partialDeepStrictEqual(partial.candidates[0], { providerMatch: "partial" })
  const absent = await resolveTarget(invoke, { provider: "other" })
  assert.equal(absent.resolution, "provider_not_found")
  assert.deepEqual(checked, ["codex", "codex-beta"])
})

test("ambiguous targets share a bounded probe budget and do not expose catalog or error details", async () => {
  let probes = 0
  const result = await resolveTarget(async (method, args) => {
    if (method === "deskfleet_remote_machines") return { machines: ["a", "b", "c", "d"].map(id => host(id, "Studio")) }
    if (method === "deskfleet_remote_machine") return catalog(
      [project, { ...project, id: "also" }],
      Array.from({ length: 5 }, (_, i) => ({ ...provider, id: "choice-" + i, binaryPath: "private-command" })),
    )
    if (method === "deskfleet_remote_provider_probe") {
      probes++
      if (args.machineId === "b") throw new Error("private-error")
      return working
    }
    return [{ remaining: 0.8, detail: "private-quota" }]
  }, { machine: "Studio", workspace: "Orchard", provider: "Codex" })
  assert.equal(probes, 4)
  assert.deepEqual(result.ambiguous, ["machine", "workspace", "provider"])
  assert.equal(result.resolution, "ambiguous")
  assert.doesNotMatch(JSON.stringify(result), /private/)
})

test("changed access, missing tools, login and quota uncertainty are distinct from readiness", async () => {
  for (const [expected, probe, quota] of [
    ["install_required", { status: "missing" }],
    ["invalid_configuration", { status: "invalid" }],
    ["probe_unknown", null],
    ["login_required", { status: "found", auth: "unauthenticated" }],
    ["auth_unknown", { status: "found", auth: "unknown" }],
    ["quota_unknown", working, null],
    ["quota_unknown", working, []],
    ["quota_exhausted", working, [{ remaining: 0 }]],
    ["check_quota_limits", working, [{ remaining: 0.4 }, { remaining: 0 }]],
    ["ready", working, [{ remaining: 1 }]],
  ] as const) {
    let usage = 0
    const result = await resolveTarget(async method => {
      if (method === "deskfleet_remote_machines") return { machines: [host("a")] }
      if (method === "deskfleet_remote_machine") return catalog()
      if (method === "deskfleet_remote_provider_probe") return probe
      usage++
      return quota
    }, {})
    assert.equal(usage, probe === working ? 1 : 0)
    assert.equal(result.resolution, expected)
    assert.partialDeepStrictEqual(result.candidates[0], { providers: [{ readiness: expected }] })
  }
  const denied = await resolveTarget(async method => {
    if (method === "deskfleet_remote_machines") return { machines: [host("a")] }
    assert.equal(method, "deskfleet_remote_machine")
    return { ...catalog(), access: { allowSessions: false } }
  }, {})
  assert.partialDeepStrictEqual(denied.candidates[0], { unavailable: true, reason: "session_access_denied" })
  assert.equal(denied.resolution, "session_access_denied")
})
