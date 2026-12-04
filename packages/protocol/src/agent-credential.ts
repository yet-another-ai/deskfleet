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
  /**
   * Identifies one *pending* question. Concurrent duplicate prompts for the
   * same operation share it, so they raise a single notification; once a
   * question settles, the next prompt for the same operation gets a fresh
   * requestId so a retry after a wrong answer does notify again.
   */
  requestId: string
  terminalId: string
  /** The program that asked, for example `sudo` or `ssh`. */
  program: string
  /** Human-readable identity of the interrupted operation. */
  operation: string
  /**
   * How the answer must be presented. `secret` masks the field and stores
   * `[redacted]`; `confirmation` is a visible yes/no choice, because
   * `SSH_ASKPASS_REQUIRE=force` also routes ssh's host-key question here and
   * that answer is neither secret nor maskable.
   */
  kind: CredentialRequestKind
  turnId?: string
  toolCallId?: string
  machineId?: string
  teamId?: string
}

export type CredentialRequestKind = "secret" | "confirmation"

export const CREDENTIAL_SECRET_FIELD = "secret"
export const CREDENTIAL_CONFIRMATION_FIELD = "confirm"
const CONFIRMATION_CHOICES = ["yes", "no"]

/**
 * Classifies a prompt by the answer it needs, from the prompt text alone.
 *
 * `SSH_ASKPASS_REQUIRE=force` makes ssh route its host-key verification
 * question through the same helper as a passphrase. Rendering that as a masked
 * secret field is wrong twice over: the user cannot read what they are
 * approving, and a non-secret answer would be persisted as `[redacted]`.
 */
export function classifyCredentialPrompt(prompt: string): CredentialRequestKind {
  // Keep this narrow: only prompts that visibly offer a yes/no choice.
  if (/\byes\/no\b/iu.test(prompt)) return "confirmation"
  if (/\bare you sure you want to continue connecting\b/iu.test(prompt)) return "confirmation"
  return "secret"
}

/** Keep command words intact when an operation is displayed in a notification. */
export function credentialOperationLabel(raw: string): string {
  const label = raw.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()
  const chars = Array.from(label)
  if (chars.length <= 80) return label
  const head = chars.slice(0, 79).join("")
  const boundary = head.lastIndexOf(" ")
  return boundary > 0 ? head.slice(0, boundary) + " …" : "…"
}

/** Prompts can echo arbitrary program output; keep them short and single-line. */
export function sanitizeCredentialPrompt(raw: string, limit = 200): string {
  const collapsed = raw.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim()
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed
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
  // `kind` is additive: a question journaled before it existed is a secret one.
  const kind: CredentialRequestKind = record.kind === "confirmation" ? "confirmation" : "secret"
  return { ...record, kind } as CredentialRequestMeta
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
  const confirmation = options.meta.kind === "confirmation"
  const prompt = sanitizeCredentialPrompt(options.prompt, confirmation ? 4096 : 200)
  const properties = confirmation
    ? {
        // A visible choice: no `isSecret`, so the user reads what they approve
        // and the answer is journaled as itself rather than as `[redacted]`.
        [CREDENTIAL_CONFIRMATION_FIELD]: {
          type: "string",
          title: prompt || "Confirm",
          enum: [...CONFIRMATION_CHOICES],
        },
      }
    : {
        [CREDENTIAL_SECRET_FIELD]: {
          type: "string",
          title: prompt || "Credential",
          minLength: 1,
          _meta: { codex: { isSecret: true } },
        },
      }
  return {
    mode: "form",
    sessionId: options.providerSessionId,
    message: prompt || (confirmation
      ? `${options.meta.program} needs a confirmation`
      : `${options.meta.program} is asking for a credential`),
    requestedSchema: {
      type: "object",
      properties,
      required: [confirmation ? CREDENTIAL_CONFIRMATION_FIELD : CREDENTIAL_SECRET_FIELD],
    },
    _meta: { deskfleet: { credentialRequest: { ...options.meta } } },
  } as acp.CreateElicitationRequest
}

/**
 * True when this request's answer carries secret material.
 *
 * Callers that fingerprint or otherwise derive a stored value from a response
 * must consult this first: an unsalted digest of a user-chosen passphrase is
 * offline-crackable, so secret answers get no derived value at all.
 */
export function hasSecretAnswer(request: unknown): boolean {
  const meta = credentialRequestMeta(request)
  return meta !== undefined && meta.kind === "secret"
}

/** Reads the plaintext answer for in-process delivery; never persist this value. */
export function credentialAnswer(response: unknown): string | undefined {
  if (!response || typeof response !== "object" || !("action" in response)) return undefined
  if ((response as { action?: unknown }).action !== "accept") return undefined
  const content = (response as { content?: unknown }).content
  if (!content || typeof content !== "object") return undefined
  const record = content as Record<string, unknown>
  const value = record[CREDENTIAL_SECRET_FIELD] ?? record[CREDENTIAL_CONFIRMATION_FIELD]
  return typeof value === "string" ? value : undefined
}
