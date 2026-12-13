export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object")
  return value as Record<string, unknown>
}

export function sessionId(value: unknown): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) {
    throw new Error("Invalid session ID")
  }
}

export function uint(value: unknown, label: string, positive = false): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < (positive ? 1 : 0) || value > 0xffff_ffff) {
    throw new Error(`Invalid ${label}`)
  }
}
