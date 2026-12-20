import { describe, expect, test } from "vitest"
import { createMemoryStorage, createScopedPluginStorage } from "./storage.ts"

describe("createScopedPluginStorage", () => {
  test("fails fast on invalid keys consistently across get, getJson, set, and remove", () => {
    const storage = createScopedPluginStorage(createMemoryStorage(), "alpha-tool")

    for (const invalid of ["", "   ", "a\0b"]) {
      expect(() => storage.get(invalid)).toThrow("Invalid plugin storage key")
      expect(() => storage.getJson(invalid)).toThrow("Invalid plugin storage key")
      expect(() => storage.set(invalid, "value")).toThrow("Invalid plugin storage key")
      expect(() => storage.remove(invalid)).toThrow("Invalid plugin storage key")
    }
  })

  test("still returns null when the backing storage throws on valid get keys", () => {
    const storage = createScopedPluginStorage({
      getItem: () => { throw new Error("SecurityError") },
      setItem: () => {},
      removeItem: () => {},
    }, "alpha-tool")

    expect(storage.get("token")).toBeNull()
    expect(storage.getJson("token")).toBeUndefined()
  })
})
