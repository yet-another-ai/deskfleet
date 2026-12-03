import * as acp from "@agentclientprotocol/sdk/unstable"

/**
 * An interactive credential prompt that interrupted a program and needs a human.
 *
 * This reuses the durable `elicitation` event kind rather than adding an
 * `AgentEvent["kind"]` variant: the kind list is a closed Serde enum in
 * `crates/model/src/agent.rs`, so a new variant would fail to deserialize on
 * every older daemon and central server. An additive `_meta` discriminator on
 * an existing shape keeps historical and unknown payloads readable unchanged.
 */
export interface CredentialRequestMeta {
  /** Stable across repeated prompts for the same operation, so retries do not re-notify. */
  requestId: string
  terminalId: string
  /** The program that asked, for example `sudo` or `ssh`. */
  program: string
  /** Human-readable identity of the interrupted operation. */
  operation: string
  turnId?: string
  toolCallId?: string
  machineId?: string
  teamId?: string
}

export const CREDENTIAL_SECRET_FIELD = "secret"

/** Prompts can echo arbitrary program output; keep them short and single-line. */
export function sanitizeCredentialPrompt(raw: string): string {
  const collapsed = raw.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim()
  return collapsed.length > 200 ? `${collapsed.slice(0, 200)}…` : collapsed
}

export function credentialRequestMeta(request: unknown): CredentialRequestMeta | undefined {
  if (!request || typeof request !== "object" || !("_meta" in request)) return undefined
  const meta = (request as { _meta?: unknown })._meta
  if (!meta || typeof meta !== "object" || !("deskfleet" in meta)) return undefined
  const scope = (meta as { deskfleet?: unknown }).deskfleet
  if (!scope || typeof scope !== "object" || !("credentialRequest" in scope)) return undefined
  const value = (scope as { credentialRequest?: unknown }).credentialRequest
  if (!value || typeof value !== "object") return undefined
  const record = value as Partial<CredentialRequestMeta>
  if (typeof record.requestId !== "string" || !record.requestId
    || typeof record.terminalId !== "string" || typeof record.program !== "string"
    || typeof record.operation !== "string") return undefined
  return record as CredentialRequestMeta
}

export function isCredentialRequest(request: unknown): boolean {
  return credentialRequestMeta(request) !== undefined
}

/**
 * A one-field secret form. The field carries the same `isSecret` marker the
 * existing elicitation redaction already understands, so the answer is stored
 * as `[redacted]` by `redactElicitationResponse` without any new code path.
 */
export function buildCredentialRequest(options: {
  providerSessionId: string
  prompt: string
  meta: CredentialRequestMeta
}): acp.CreateElicitationRequest {
  const prompt = sanitizeCredentialPrompt(options.prompt)
  return {
    mode: "form",
    sessionId: options.providerSessionId,
    message: prompt || `${options.meta.program} is asking for a credential`,
    requestedSchema: {
      type: "object",
      properties: {
        [CREDENTIAL_SECRET_FIELD]: {
          type: "string",
          title: prompt || "Credential",
          minLength: 1,
          _meta: { codex: { isSecret: true } },
        },
      },
      required: [CREDENTIAL_SECRET_FIELD],
    },
    _meta: { deskfleet: { credentialRequest: { ...options.meta } } },
  } as acp.CreateElicitationRequest
}

/** Reads the plaintext answer for in-process delivery; never persist this value. */
export function credentialAnswer(response: unknown): string | undefined {
  if (!response || typeof response !== "object" || !("action" in response)) return undefined
  if ((response as { action?: unknown }).action !== "accept") return undefined
  const content = (response as { content?: unknown }).content
  if (!content || typeof content !== "object") return undefined
  const value = (content as Record<string, unknown>)[CREDENTIAL_SECRET_FIELD]
  return typeof value === "string" ? value : undefined
}
