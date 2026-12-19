import { expect, test } from "vitest"
import { CentralRequestError, HttpError, centralRequestFailure, deserializeCentralRequestError, isMachineUnreachableError, requestDiagnostics, serializeCentralRequestError } from "./request-diagnostics.ts"

test("summarizes nested network and aggregate causes without their addresses or messages", () => {
  const denied = Object.assign(new Error("connect ECONNREFUSED 192.0.2.10:443"), { code: "ECONNREFUSED", syscall: "connect", address: "192.0.2.10" })
  const timeout = Object.assign(new Error("connect to private.fleet.example timed out"), { code: "ETIMEDOUT" })
  const cause = new TypeError("fetch failed", { cause: new AggregateError([denied, timeout], "private host") })
  const error = centralRequestFailure(cause, {
    method: "POST", path: "/api/teams/private-team/machines/private-machine/rpc?token=secret",
    body: { method: "_deskfleet/agent/configuration", params: { provider: "private-provider", model: "private-model" } }, elapsedMs: 12.6,
  })
  expect(error).toBeInstanceOf(CentralRequestError)
  expect(error.name).toBe("TypeError")
  expect(error.message).toBe("fetch failed")
  expect(error.cause).toBe(cause)
  expect(error.diagnostics).toEqual({
    method: "POST", route: "/api/teams/:teamId/machines/:machineId/rpc", rpcMethod: "_deskfleet/agent/configuration", elapsedMs: 13,
    kind: "timeout", transport: "node_fetch", phase: "fetch",
    causes: [{ name: "TypeError" }, { name: "AggregateError" }, { name: "Error", code: "ECONNREFUSED", syscall: "connect" }, { name: "Error", code: "ETIMEDOUT" }],
  })
  const serialized = JSON.stringify(serializeCentralRequestError(error))
  for (const secret of ["192.0.2.10", "private", "secret"]) expect(serialized).not.toContain(secret)
})

test("unknown routes, methods and cause properties cannot become diagnostic values", () => {
  const cause = Object.assign(new Error("fetch failed"), { name: "private-user", code: "private-key", syscall: "private-host" })
  const error = centralRequestFailure(cause, {
    method: "private-method", path: "/api/private-workspace/private-file?token=secret", body: { method: "private-rpc" }, elapsedMs: 2,
  })
  expect(error.diagnostics).toEqual({ method: "unknown", route: "unknown", elapsedMs: 2, causes: [{ name: "Error" }], kind: "network", transport: "node_fetch", phase: "fetch" })
  const rpc = centralRequestFailure(cause, { method: "POST", path: "/api/teams/private-team/machines/private/rpc", body: { method: "private-rpc" }, elapsedMs: 2 })
  expect(rpc.diagnostics.rpcMethod).toBeUndefined()
  expect(JSON.stringify(serializeCentralRequestError(error))).not.toContain("private")
})

test("route templates remove encoded identifiers and query values", () => {
  const error = centralRequestFailure(new TypeError("fetch failed"), {
    method: "GET", path: "/api/teams/private-team/machines/user%2Fmachine/sessions/private-session/events?after=secret#private", elapsedMs: 1,
  })
  expect(error.diagnostics.route).toBe("/api/teams/:teamId/machines/:machineId/sessions/:sessionId/events")
})

test.each([
  ["PUT", "/api/me/telemetry-consent?token=secret", "/api/me/telemetry-consent"],
  ["PUT", "/api/me/prompt-snippets", "/api/me/prompt-snippets"],
  ["PUT", "/api/push/subscription", "/api/push/subscription"],
  ["DELETE", "/api/auth/sessions/private-session", "/api/auth/sessions/:sessionId"],
  ["POST", "/api/auth/sessions/renew", "/api/auth/sessions/renew"],
  ["POST", "/api/auth/sessions/revoke-all", "/api/auth/sessions/revoke-all"],
  ["PATCH", "/api/auth/passkeys/private-passkey", "/api/auth/passkeys/:passkeyId"],
  ["PUT", "/api/admin/plan-quotas/pro", "/api/admin/plan-quotas/:plan"],
  ["PUT", "/api/admin/credit-rates", "/api/admin/credit-rates"],
  ["GET", "/api/teams/private-team/turn-settings", "/api/teams/:teamId/turn-settings"],
  ["GET", "/api/integrations/github/repository-items?owner=private", "/api/integrations/github/repository-items"],
  ["POST", "/api/integrations/github/authorization/start", "/api/integrations/github/authorization/start"],
  ["POST", "/api/auth/login", "/api/auth/login"],
  ["POST", "/api/auth/captcha/challenge", "/api/auth/captcha/challenge"],
])("maps allowlisted route %s %s to %s without leaking identifiers", (method, path, expected) => {
  const error = centralRequestFailure(new TypeError("fetch failed"), { method, path, elapsedMs: 5 })
  expect(error.diagnostics.method).toBe(method)
  expect(error.diagnostics.route).toBe(expected)
  expect(JSON.stringify(serializeCentralRequestError(error))).not.toMatch(/private|secret/u)
})

test("cause summaries are bounded and terminate on cycles", () => {
  const cyclic = new Error("private")
  cyclic.cause = cyclic
  const cause = new AggregateError([cyclic, ...Array.from({ length: 20 }, () => Object.assign(new Error("private"), { code: "ENOTFOUND" }))])
  cause.cause = cause
  const error = centralRequestFailure(cause, { method: "GET", path: "/api/site", elapsedMs: 0 })
  expect(error.diagnostics.causes).toHaveLength(8)
  expect(error.diagnostics.causes[0]).toEqual({ name: "AggregateError" })
  expect(error.diagnostics.causes.at(-1)).toEqual({ name: "Error", code: "ENOTFOUND" })
})

test("IPC serialization preserves the request caller stack and excludes the local cause", () => {
  const cause = new TypeError("fetch failed", { cause: Object.assign(new Error("private host"), { code: "ENOTFOUND" }) })
  cause.stack = "TypeError: fetch failed"
  const error = centralRequestFailure(cause, { method: "GET", path: "/api/site", elapsedMs: 7 }, "Error\n    at loadCatalog (app.js:25:9)")
  const serialized = serializeCentralRequestError(error)!
  expect(serialized.stack).toBe("TypeError: fetch failed\n    at loadCatalog (app.js:25:9)")
  expect(serialized).not.toHaveProperty("cause")
  const restored = deserializeCentralRequestError(JSON.parse(JSON.stringify(serialized)))
  expect(restored).toBeInstanceOf(CentralRequestError)
  expect(restored.name).toBe("TypeError")
  expect(restored.message).toBe("fetch failed")
  expect(restored.stack).toBe(error.stack)
  expect(restored.diagnostics).toEqual(error.diagnostics)
  expect(restored.cause).toBeUndefined()
  expect(serializeCentralRequestError(new Error("other failure"))).toBeUndefined()
})

test("serialized main stacks omit installation paths while retaining source coordinates", () => {
  const error = centralRequestFailure(new TypeError("fetch failed"), { method: "GET", path: "/api/site", elapsedMs: 1 }, [
    "Error",
    "    at HttpCentralClient.request (file:///Users/alice/Applications/DeskFleet.app/Contents/Resources/app.asar/out/main/index.js:83:21)",
    "    at HttpCentralClient.rpc (/home/alice/deskfleet/resources/app.asar/out/main/index.js:191:39)",
    "    at invoke (C:\\Users\\alice\\AppData\\Local\\deskfleet\\app.asar\\out\\main\\index.js:98:15)",
    "    at file:///C:/Users/alice/Apps/deskfleet/main.js:42:9",
    "    at /Users/alice/Applications/DeskFleet Dev/main.js:10:5",
    "    at processTicksAndRejections (node:internal/process/task_queues:104:5)",
    "    at renderer (app://./assets/index-abc.js:20:8)",
    "    at browser (https://app.example/assets/index.js:30:7)",
  ].join("\n"))
  const serialized = serializeCentralRequestError(error)!
  expect(serialized.stack).toBe([
    "TypeError: fetch failed",
    "    at HttpCentralClient.request (app:///index.js:83:21)",
    "    at HttpCentralClient.rpc (app:///index.js:191:39)",
    "    at invoke (app:///index.js:98:15)",
    "    at app:///main.js:42:9",
    "    at app:///main.js:10:5",
    "    at processTicksAndRejections (node:internal/process/task_queues:104:5)",
    "    at renderer (app://./assets/index-abc.js:20:8)",
    "    at browser (https://app.example/assets/index.js:30:7)",
  ].join("\n"))
  for (const path of ["alice", "Users", "Applications", "home", "AppData", "app.asar"]) expect(serialized.stack).not.toContain(path)
  expect(error.stack).toContain("/Users/alice/")
})

test.each([
  "file:///Users/alice/Applications/DeskFleet.app/main.js:12:3",
  "/home/alice/deskfleet/main.js:12:3",
  "C:\\Users\\alice\\AppData\\Local\\deskfleet\\main.js:12:3",
  "file:///C:/Users/alice/AppData/Local/deskfleet/main.js:12:3",
])("serialized async stack frames omit local paths: %s", location => {
  const error = centralRequestFailure(new TypeError("fetch failed"), { method: "GET", path: "/api/site", elapsedMs: 1 }, [
    "Error",
    `    at async ${location}`,
    `    at async loadConfiguration (${location})`,
  ].join("\n"))
  const serialized = serializeCentralRequestError(error)!
  expect(serialized.stack).toBe([
    "TypeError: fetch failed",
    "    at async app:///main.js:12:3",
    "    at async loadConfiguration (app:///main.js:12:3)",
  ].join("\n"))
  expect(serialized.stack).not.toContain("alice")
  expect(error.stack).toContain(location)
})

test("isMachineUnreachableError distinguishes transport/gateway failures from business errors", () => {
  const rpcPath = "/api/teams/team-1/machines/m1/rpc"
  const network = centralRequestFailure(new TypeError("fetch failed"), { method: "POST", path: rpcPath, elapsedMs: 100 })
  const timeout = centralRequestFailure(Object.assign(new Error("timed out"), { name: "TimeoutError" }), { method: "POST", path: rpcPath, elapsedMs: 15_000 })
  const http = (status: number, code?: string) => new HttpError(status, `HTTP ${status}`, undefined, code,
    requestDiagnostics(undefined, { method: "POST", path: rpcPath, elapsedMs: 55_000, kind: "http", phase: "response_body", status }))
  const ipc504 = deserializeCentralRequestError(serializeCentralRequestError(http(504))!)

  expect(isMachineUnreachableError(network)).toBe(true)
  expect(isMachineUnreachableError(timeout)).toBe(true)
  expect(isMachineUnreachableError(http(502))).toBe(true)
  expect(isMachineUnreachableError(http(503, "machine_offline"))).toBe(true)
  expect(isMachineUnreachableError(http(503, "machine_busy"))).toBe(true)
  expect(isMachineUnreachableError(http(504))).toBe(true)
  expect(isMachineUnreachableError(http(504, "daemon_timeout"))).toBe(true)
  expect(isMachineUnreachableError(ipc504)).toBe(true)

  expect(isMachineUnreachableError(http(422, "daemon_error"))).toBe(false)
  expect(isMachineUnreachableError(http(400, "invalid_request"))).toBe(false)
  expect(isMachineUnreachableError(http(500, "internal"))).toBe(false)
  expect(isMachineUnreachableError(new Error("No update is available"))).toBe(false)
})
