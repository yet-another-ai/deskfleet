import assert from "node:assert/strict"
import test from "node:test"
import { RequestError } from "@agentclientprotocol/sdk/unstable"
import { extractErrorDataDetail, formatErrorMessage, redactSensitiveErrorText, redactSensitiveValue } from "./error-message.ts"

test("formatErrorMessage preserves ACP RequestError data.details without duplicating message", () => {
  const mcpFailure = RequestError.internalError({
    details: "mcp-client(HomeAssistant): initial connection or tool synchronization failed",
  })
  assert.equal(
    formatErrorMessage(mcpFailure),
    "Internal error: mcp-client(HomeAssistant): initial connection or tool synchronization failed",
  )

  assert.equal(
    formatErrorMessage(RequestError.internalError({ message: "upstream timeout" })),
    "Internal error: upstream timeout",
  )
  assert.equal(
    formatErrorMessage(RequestError.internalError("disk full")),
    "Internal error: disk full",
  )
  assert.equal(
    formatErrorMessage(RequestError.internalError({ error: { details: "nested cause" } })),
    "Internal error: nested cause",
  )
  assert.equal(
    formatErrorMessage(RequestError.internalError({ details: "Internal error" })),
    "Internal error",
  )
  assert.equal(
    formatErrorMessage(RequestError.internalError({ details: "Internal error: already prefixed" })),
    "Internal error: already prefixed",
  )
  assert.equal(
    formatErrorMessage(RequestError.methodNotFound("session/set_mode")),
    '"Method not found": session/set_mode',
  )
  assert.equal(
    formatErrorMessage(RequestError.authRequired()),
    "Authentication required",
  )
})

test("formatErrorMessage handles plain JSON-RPC error objects, envelopes, and primitives", () => {
  assert.equal(
    formatErrorMessage({
      code: -32603,
      message: "Internal error",
      data: { details: "mcp-client(HomeAssistant): initial connection or tool synchronization failed" },
    }),
    "Internal error: mcp-client(HomeAssistant): initial connection or tool synchronization failed",
  )
  assert.equal(
    formatErrorMessage({
      jsonrpc: "2.0",
      id: 2,
      error: {
        code: -32603,
        message: "Internal error",
        data: { details: "mcp-client(HomeAssistant): initial connection or tool synchronization failed" },
      },
    }),
    "Internal error: mcp-client(HomeAssistant): initial connection or tool synchronization failed",
  )
  assert.equal(formatErrorMessage({ code: -32000, message: "Session not found" }), "Session not found")
  assert.equal(formatErrorMessage(new Error("Regular error")), "Regular error")
  assert.equal(formatErrorMessage("plain string"), "plain string")
  assert.equal(formatErrorMessage(null), "null")
  assert.equal(extractErrorDataDetail({ details: "  trimmed detail  " }), "trimmed detail")
  assert.equal(extractErrorDataDetail({ method: "session/new" }), undefined)
  assert.equal(
    formatErrorMessage({
      code: -32603,
      message: "Internal error",
      data: { details: "mcp-client(HomeAssistant): failed (Authorization: Bearer super-secret-ha-token)" },
    }),
    "Internal error: mcp-client(HomeAssistant): failed (Authorization: [REDACTED])",
  )
})

test("redaction strips sensitive headers, tokens, and URL credentials without mangling ordinary prose", () => {
  assert.equal(
    redactSensitiveErrorText("Authorization: Bearer eyJsecret.token.value"),
    "Authorization: [REDACTED]",
  )
  assert.equal(
    redactSensitiveErrorText("failed (Authorization: Bearer super-secret-ha-token)"),
    "failed (Authorization: [REDACTED])",
  )
  assert.equal(
    redactSensitiveErrorText("Request failed with Bearer sk-live_12345 and Basic dXNlcjpwYXNz"),
    "Request failed with Bearer [REDACTED] and Basic [REDACTED]",
  )
  assert.equal(
    redactSensitiveErrorText("Failed to reach https://alice:s3cr3t@homeassistant.local:8123/api/mcp?access_token=tok_123"),
    "Failed to reach https://[REDACTED]@homeassistant.local:8123/api/mcp?access_token=[REDACTED]",
  )
  assert.equal(
    redactSensitiveErrorText("Basic authentication failed; Bearer token expired for http://homeassistant.local:8123/api/mcp"),
    "Basic authentication failed; Bearer token expired for http://homeassistant.local:8123/api/mcp",
  )
  assert.deepEqual(
    redactSensitiveValue({
      url: "http://homeassistant.local:8123/api/mcp",
      headers: { Authorization: "Bearer secret", "X-Custom": "private-value" },
      apiKey: "sk-123",
      attempts: 2,
    }),
    {
      url: "http://homeassistant.local:8123/api/mcp",
      headers: { Authorization: "[REDACTED]", "X-Custom": "[REDACTED]" },
      apiKey: "[REDACTED]",
      attempts: 2,
    },
  )
})
