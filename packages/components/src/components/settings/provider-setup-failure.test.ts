import { expect, test } from "vitest"
import { setupOutputTail } from "./provider-setup-failure.ts"

test("keeps the last non-empty output lines within the details budget", () => {
  const output = `${Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n")}\n\n`
  expect(setupOutputTail(output).split("\n")).toHaveLength(20)
  expect(setupOutputTail(output).startsWith("line 11\n")).toBe(true)
  expect(setupOutputTail("short")).toBe("short")
  expect(setupOutputTail("\n\n")).toBe("")
  expect(setupOutputTail(`Error: ${"a".repeat(5_000)}`)).toHaveLength(4_000)
})
