import type { MemoryScopeContext } from "eve/memory"

type CallerSession = MemoryScopeContext["session"]

/** The current sender may change between deliveries in a shared conversation. */
export function hasCaller(session: CallerSession): boolean {
  const current = session.auth.current
  return current?.authenticator === "deskfleet" && current.principalType === "user"
    && !!current.principalId && current.attributes.sessionId === session.id
    && typeof current.attributes.loginId === "string" && !!current.attributes.loginId
    && typeof current.attributes.teamId === "string" && !!current.attributes.teamId
}

export function gatewayUrl(path: string): string {
  const base = process.env.DESKFLEET_SUPER_AGENT_API_URL || "http://127.0.0.1:8080"
  return base.replace(/\/+$/, "") + path
}

/** Private API calls use the same current principal envelope as Eve's MCP connection. */
export async function gateway(path: string, session: CallerSession, body: unknown, signal?: AbortSignal): Promise<unknown> {
  if (!hasCaller(session)) throw new Error("DeskFleet user context unavailable")
  const token = process.env.DESKFLEET_SUPER_AGENT_SECRET
  if (!token) throw new Error("DeskFleet gateway unavailable")
  const response = await fetch(gatewayUrl(path), {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "eve-forwarded-principal": Buffer.from(JSON.stringify({ current: session.auth.current })).toString("base64url"),
    },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    const data = await response.json().catch(() => undefined)
    const detail = data?.error?.message
    throw new Error(typeof detail === "string" ? detail : `DeskFleet request failed (${response.status})`)
  }
  return response.json()
}
