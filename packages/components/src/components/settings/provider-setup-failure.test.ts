import { expect, test } from "vitest"
import { providerFailureLine, setupOutputContext, setupOutputTail } from "./provider-setup-failure.ts"

test("prefers the provider's own failure line over progress output", () => {
  expect(providerFailureLine("Opening browser…\nWaiting for Google…\nError: invalid_grant: Token has been expired or revoked.\nDone.")).toBe("Error: invalid_grant: Token has been expired or revoked.")
  expect(providerFailureLine("\n \n")).toBeUndefined()
})

test("falls back to the last non-empty line and bounds a long detail", () => {
  expect(providerFailureLine("\n \nThis line has no keyword\nLast line\n\n")).toBe("Last line")
  expect(providerFailureLine("a".repeat(500))?.length).toBe(400)
})

test("keeps the last non-empty output lines within the alert budget", () => {
  const output = `${Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n")}\n\n`
  expect(setupOutputTail(output).split("\n")).toHaveLength(20)
  expect(setupOutputTail(output).startsWith("line 11\n")).toBe(true)
  expect(setupOutputTail("short")).toBe("short")
  expect(setupOutputTail("\n\n")).toBe("")
})

test("removes the line already quoted above the disclosure", () => {
  const output = "Opening browser for Google sign-in…\nError: invalid_grant: Token has been expired or revoked.\nRetrying once…\n"
  expect(setupOutputContext(output, "Error: invalid_grant: Token has been expired or revoked.")).toBe("Opening browser for Google sign-in…\nRetrying once…")
  expect(setupOutputContext(output, undefined)).toBe(setupOutputTail(output))
  expect(setupOutputContext("Error: invalid_grant only\n", "Error: invalid_grant only")).toBe("")
})

test("matches a truncated detail against the original output line", () => {
  const output = `Error: ${"a".repeat(500)}\nnext line`
  expect(providerFailureLine(output)).toHaveLength(400)
  expect(setupOutputContext(output, providerFailureLine(output))).toBe("next line")
})
