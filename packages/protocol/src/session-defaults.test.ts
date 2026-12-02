import assert from "node:assert/strict"
import test from "node:test"
import {
  emptySessionDefaultsSnapshot,
  parseCoordinatorOptionsParams,
  parseSessionDefaultsUpdate,
  parseStoredSessionDefaults,
} from "./session-defaults.ts"

test("parseSessionDefaultsUpdate accepts independent updates and clears", () => {
  const coordinatorOnly = parseSessionDefaultsUpdate({
    coordinator: { provider: "claude-code", model: "claude-sonnet-4-6", reasoningEffort: "low" },
  })
  assert.deepEqual(coordinatorOnly, {
    coordinator: { provider: "claude-code", model: "claude-sonnet-4-6", reasoningEffort: "low" },
  })

  const executorAndMode = parseSessionDefaultsUpdate({
    executor: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
    permissionMode: { provider: "codex", mode: "read-only" },
    toolApproval: "manual",
  })
  assert.deepEqual(executorAndMode, {
    executor: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
    permissionMode: { provider: "codex", mode: "read-only" },
    toolApproval: "manual",
  })

  const cleared = parseSessionDefaultsUpdate({
    coordinator: null,
    executor: null,
    permissionMode: null,
    toolApproval: null,
  })
  assert.deepEqual(cleared, {
    coordinator: null,
    executor: null,
    permissionMode: null,
    toolApproval: null,
  })
})

test("parseSessionDefaultsUpdate requires explicit confirmation for automatic tool approval", () => {
  assert.throws(
    () => parseSessionDefaultsUpdate({ toolApproval: "auto" }),
    /Explicit confirmation is required/u,
  )
  assert.throws(
    () => parseSessionDefaultsUpdate({ toolApproval: "auto", confirmAutoApprove: false }),
    /Explicit confirmation is required/u,
  )
  const confirmed = parseSessionDefaultsUpdate({ toolApproval: "auto", confirmAutoApprove: true })
  assert.equal(confirmed.toolApproval, "auto")
  assert.equal(confirmed.confirmAutoApprove, true)
})

test("parseSessionDefaultsUpdate rejects invalid shapes, unknown fields, and empty updates", () => {
  assert.throws(() => parseSessionDefaultsUpdate({}), /at least one/u)
  assert.throws(() => parseSessionDefaultsUpdate({ extra: 1 }), /Unknown session defaults field/u)
  assert.throws(() => parseSessionDefaultsUpdate({ executor: { provider: "../bad" } }), /Invalid provider ID/u)
  assert.throws(() => parseSessionDefaultsUpdate({ permissionMode: { provider: "codex", mode: "" } }), /Invalid permission mode/u)
  assert.throws(() => parseSessionDefaultsUpdate({ toolApproval: "always" }), /manual.*auto/u)
})

test("parseStoredSessionDefaults fails closed when persisted config is corrupted", () => {
  const malformed = parseStoredSessionDefaults("corrupt")
  assert.deepEqual(malformed.defaults, {})
  assert.ok(malformed.invalidReasons.toolApproval)

  const invalidModeWithAuto = parseStoredSessionDefaults({
    coordinator: { provider: "claude-code", model: "claude-sonnet-4-6" },
    permissionMode: { provider: "codex", mode: "" },
    toolApproval: "auto",
  })
  assert.deepEqual(invalidModeWithAuto.defaults, {
    coordinator: { provider: "claude-code", model: "claude-sonnet-4-6" },
  })
  assert.ok(invalidModeWithAuto.invalidReasons.permissionMode)
  assert.ok(invalidModeWithAuto.invalidReasons.toolApproval)

  const invalidExecutorWithAuto = parseStoredSessionDefaults({
    executor: { provider: "bad provider!" },
    toolApproval: "auto",
  })
  assert.deepEqual(invalidExecutorWithAuto.defaults, {})
  assert.ok(invalidExecutorWithAuto.invalidReasons.executor)
  assert.ok(invalidExecutorWithAuto.invalidReasons.toolApproval)
})

test("parseCoordinatorOptionsParams and emptySessionDefaultsSnapshot validate inputs", () => {
  assert.deepEqual(parseCoordinatorOptionsParams({ provider: "codex", model: "gpt-5.4" }), {
    provider: "codex",
    model: "gpt-5.4",
  })
  assert.throws(() => parseCoordinatorOptionsParams({ provider: "bad/id" }), /Invalid provider ID/u)
  assert.deepEqual(emptySessionDefaultsSnapshot(), {
    defaults: {},
    validation: { coordinator: true, executor: true, permissionMode: true, toolApproval: true },
  })
})
