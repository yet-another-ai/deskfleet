import { afterEach, expect, test, vi } from "vitest"
import { apiRequest } from "./api-request.ts"
import { CentralRequestError, HttpError, serializeCentralRequestError } from "./request-diagnostics.ts"

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

test.each(["POST", "PUT", "PATCH", "DELETE"])("%s is not automatically replayed after a network failure", async method => {
  const cause = new TypeError("fetch failed")
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(cause)
  await expect(apiRequest("https://fleet.example/api/teams", { method, json: { name: "Team" }, fetch })).rejects.toMatchObject({
    cause, diagnostics: { kind: "network", method },
  })
  expect(fetch).toHaveBeenCalledOnce()
})

test.each([401, 403, 409, 422])("HTTP %s preserves its business error without retrying", async status => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ error: { code: "quota_reached", message: "Limit reached" } }, { status }))
  const error = await apiRequest("https://fleet.example/api/teams", { fetch }).catch(error => error)
  expect(error).toBeInstanceOf(HttpError)
  if (!(error instanceof HttpError)) throw error
  expect(error).toMatchObject({ status, code: "quota_reached", message: "Limit reached", diagnostics: { kind: "http" } })
  expect(error.response?.headers.get("content-type")).toBe("application/json")
  expect(fetch).toHaveBeenCalledOnce()
})

test("read timeouts get fresh attempts within one forty-five-second deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const signals: AbortSignal[] = []
  const fetch = vi.fn<typeof globalThis.fetch>(input => {
    const request = input as Request
    signals.push(request.signal)
    return new Promise((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }))
  })
  const result = apiRequest("https://fleet.example/api/teams/private-team/billing", { fetch }).catch(error => error)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(signals[0]!.aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(300)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(signals[1]!.aborted).toBe(false)
  expect(signals[1]).not.toBe(signals[0])
  await vi.advanceTimersByTimeAsync(29_700)
  const error = await result
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(error).toBeInstanceOf(CentralRequestError)
  expect(error).toMatchObject({ message: "The request timed out", diagnostics: { kind: "timeout", elapsedMs: 45_000 } })
  expect(JSON.stringify(serializeCentralRequestError(error))).not.toMatch(/fleet\.example|private-team/)
})

test("disabling retries on a read retains its fifteen-second attempt deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const fetch = vi.fn<typeof globalThis.fetch>(input => {
    const request = input as Request
    return new Promise((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }))
  })
  const result = apiRequest("https://fleet.example/api/teams", { idempotent: false, fetch }).catch(error => error)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await result).toMatchObject({ diagnostics: { kind: "timeout", elapsedMs: 15_000 } })
  await vi.advanceTimersByTimeAsync(1_000)
  expect(fetch).toHaveBeenCalledOnce()
})

test.each([false, true])("a slow admission write succeeds once with retries enabled=%s", async idempotent => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const fetch = vi.fn<typeof globalThis.fetch>(input => {
    const request = input as Request
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ admissionId: "operation" })), 90_000)
      request.signal.addEventListener("abort", () => { clearTimeout(timer); reject(request.signal.reason) }, { once: true })
    })
  })
  const result = apiRequest("https://fleet.example/api/daemon/session-admissions", {
    method: "POST", json: { operationId: "operation", kind: "create" }, idempotent, fetch,
  }).catch(error => error)
  await vi.advanceTimersByTimeAsync(65_000)
  expect(fetch).toHaveBeenCalledOnce()
  expect((fetch.mock.calls[0]![0] as Request).signal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(25_000)
  expect(await result).toEqual({ admissionId: "operation" })
  expect(fetch).toHaveBeenCalledOnce()
})

test("a slow read completes within its first attempt", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const fetch = vi.fn<typeof globalThis.fetch>(input => new Promise((resolve, reject) => {
    const { signal } = input as Request
    const timer = setTimeout(() => resolve(Response.json({ teams: [] })), 10_000)
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  }))
  const result = apiRequest("https://fleet.example/api/teams", { fetch })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(await result).toEqual({ teams: [] })
  expect(fetch).toHaveBeenCalledOnce()
})

test("a permanently stalled write stops at its deadline without being replayed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const fetch = vi.fn<typeof globalThis.fetch>(input => new Promise((_resolve, reject) => {
    const { signal } = input as Request
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  }))
  const result = apiRequest("https://fleet.example/api/teams", { method: "POST", json: { name: "Team" }, fetch }).catch(error => error)
  await vi.advanceTimersByTimeAsync(104_999)
  expect((fetch.mock.calls[0]![0] as Request).signal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(await result).toMatchObject({ diagnostics: { kind: "timeout", elapsedMs: 105_000 } })
  await vi.advanceTimersByTimeAsync(105_000)
  expect(fetch).toHaveBeenCalledOnce()
})

test("Retry-After is respected and caller cancellation interrupts the wait", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ error: { message: "Busy" } }, { status: 429, headers: { "Retry-After": "2" } }))
    .mockResolvedValue(Response.json({ ok: true }))
  const stop = new AbortController()
  const result = apiRequest("https://fleet.example/api/teams", { fetch, signal: stop.signal }).catch(error => error)
  await vi.advanceTimersByTimeAsync(1_999)
  expect(fetch).toHaveBeenCalledOnce()
  stop.abort()
  expect(await result).toMatchObject({ diagnostics: { kind: "cancelled" } })
  await vi.advanceTimersByTimeAsync(5_000)
  expect(fetch).toHaveBeenCalledOnce()
})

test("Retry-After cannot extend the total request deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({}, { status: 503, headers: { "Retry-After": "60" } }))
  const result = apiRequest("https://fleet.example/api/teams", { fetch }).catch(error => error)
  await vi.advanceTimersByTimeAsync(45_000)
  expect(await result).toMatchObject({ diagnostics: { kind: "timeout", elapsedMs: 45_000 } })
  expect(fetch).toHaveBeenCalledOnce()
})

test("a successful empty response is accepted without masking malformed JSON", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response("", { status: 200 }))
  await expect(apiRequest("https://fleet.example/api/teams", { method: "POST", fetch })).resolves.toBeUndefined()
  await expect(apiRequest("https://fleet.example/api/teams", { fetch })).rejects.toMatchObject({ diagnostics: { kind: "decode", phase: "response_body", status: 200 } })
  expect(fetch).toHaveBeenCalledTimes(2)
})

test("records spannedSuspend only when the host suspend epoch advances while a request is in flight", async () => {
  let epoch = 0
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => {
      epoch++
      throw new DOMException("timed out", "TimeoutError")
    })
    .mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"))
  const spanned = await apiRequest("https://fleet.example/api/teams", { method: "POST", fetch, suspendEpoch: () => epoch }).catch(error => error)
  const fresh = await apiRequest("https://fleet.example/api/teams", { method: "POST", fetch, suspendEpoch: () => epoch }).catch(error => error)
  expect(spanned).toMatchObject({ diagnostics: { kind: "timeout", spannedSuspend: true } })
  expect(fresh).toBeInstanceOf(CentralRequestError)
  if (!(fresh instanceof CentralRequestError)) throw fresh
  expect(fresh.diagnostics.spannedSuspend).toBeUndefined()
})

test("retains only valid UUID X-Request-Id response headers on HTTP and decode failures", async () => {
  const validId = "550e8400-e29b-41d4-a716-446655440000"
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ error: { code: "internal", message: "boom" } }, { status: 500, headers: { "X-Request-Id": validId.toUpperCase() } }))
    .mockResolvedValueOnce(Response.json({ error: { code: "internal", message: "boom" } }, { status: 500, headers: { "X-Request-Id": "private-header-value" } }))
    .mockResolvedValueOnce(new Response("<html>bad</html>", { status: 200, headers: { "X-Request-Id": validId } }))
  const withValid = await apiRequest("https://fleet.example/api/me", { method: "POST", fetch }).catch(error => error)
  const withInvalid = await apiRequest("https://fleet.example/api/me", { method: "POST", fetch }).catch(error => error)
  const withDecode = await apiRequest("https://fleet.example/api/me", { method: "POST", fetch }).catch(error => error)
  for (const failure of [withValid, withInvalid, withDecode]) expect(failure).toBeInstanceOf(CentralRequestError)
  if (!(withValid instanceof CentralRequestError) || !(withInvalid instanceof CentralRequestError) || !(withDecode instanceof CentralRequestError)) {
    throw new Error("Expected CentralRequestError failures")
  }
  expect(withValid.diagnostics.requestId).toBe(validId)
  expect(withInvalid.diagnostics.requestId).toBeUndefined()
  expect(withDecode.diagnostics.requestId).toBe(validId)
})

test("retains allowlisted GitHub API error codes on HTTP failures", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ error: { code: "github_unavailable", message: "GitHub repository data is unavailable" } }, { status: 502 }))
    .mockResolvedValueOnce(Response.json({ error: { code: "github_repository_inaccessible", message: "GitHub denied access" } }, { status: 403 }))
  const unavailable = await apiRequest("https://fleet.example/api/integrations/github/pull-request", { idempotent: false, fetch }).catch(error => error)
  const inaccessible = await apiRequest("https://fleet.example/api/integrations/github/pull-request", { idempotent: false, fetch }).catch(error => error)
  expect(unavailable).toBeInstanceOf(HttpError)
  expect(inaccessible).toBeInstanceOf(HttpError)
  if (!(unavailable instanceof HttpError) || !(inaccessible instanceof HttpError)) throw new Error("Expected HttpError failures")
  expect(unavailable.diagnostics.apiErrorCode).toBe("github_unavailable")
  expect(inaccessible.diagnostics.apiErrorCode).toBe("github_repository_inaccessible")
})

test("timeout aborts settle as CentralRequestError without unhandled rejections", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on("unhandledRejection", onUnhandled)
  try {
    const fetch = vi.fn<typeof globalThis.fetch>(input => {
      const request = input as Request
      return new Promise((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }))
    })
    const caller = new AbortController()
    const result = apiRequest("https://fleet.example/api/teams", { fetch, signal: caller.signal }).catch(error => error)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(await result).toMatchObject({ diagnostics: { kind: "timeout" } })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(unhandled).toEqual([])
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

test("extracts allowlisted Chromium net::ERR_* codes and classifies Chromium timeouts", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(new Error("net::ERR_CONNECTION_RESET while connecting to private.host"))
    .mockRejectedValueOnce(new Error("net::ERR_TIMED_OUT"))
    .mockRejectedValueOnce(new Error("net::ERR_CONNECTION_TIMED_OUT"))
    .mockRejectedValueOnce(new Error("net::ERR_UNKNOWN_PRIVATE_CODE"))
  const reset = await apiRequest("https://fleet.example/api/teams/private-team/machines", { idempotent: false, fetch, transport: "electron_net" }).catch(error => error)
  const timedOut = await apiRequest("https://fleet.example/api/teams/private-team/machines", { idempotent: false, fetch, transport: "electron_net" }).catch(error => error)
  const connectTimedOut = await apiRequest("https://fleet.example/api/teams/private-team/machines", { idempotent: false, fetch, transport: "electron_net" }).catch(error => error)
  const unknown = await apiRequest("https://fleet.example/api/teams/private-team/machines", { idempotent: false, fetch, transport: "electron_net" }).catch(error => error)
  expect(reset).toMatchObject({ diagnostics: { kind: "network", transport: "electron_net", causes: [{ name: "Error", code: "net::ERR_CONNECTION_RESET" }] } })
  expect(JSON.stringify(serializeCentralRequestError(reset)?.diagnostics)).not.toContain("private.host")
  expect(timedOut).toMatchObject({ diagnostics: { kind: "timeout", transport: "electron_net", causes: [{ name: "Error", code: "net::ERR_TIMED_OUT" }] } })
  expect(connectTimedOut).toMatchObject({ diagnostics: { kind: "timeout", transport: "electron_net", causes: [{ name: "Error", code: "net::ERR_CONNECTION_TIMED_OUT" }] } })
  expect(unknown).toMatchObject({ diagnostics: { kind: "network", transport: "electron_net", causes: [{ name: "Error" }] } })
  expect((unknown as CentralRequestError).diagnostics.causes[0]?.code).toBeUndefined()
})
