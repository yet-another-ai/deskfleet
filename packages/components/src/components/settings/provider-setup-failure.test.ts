import { expect, test } from "vitest"
import { providerFailureLine, setupOutputTail } from "./provider-setup-failure.ts"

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
