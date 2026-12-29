import { describe, expect, it } from "vitest"
import { isImeKeyEvent } from "./ime.ts"

describe("isImeKeyEvent", () => {
  it("detects active composition", () => {
    expect(isImeKeyEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true }))).toBe(true)
  })

  it("detects WebKit keyCode 229 after compositionend", () => {
    expect(isImeKeyEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: false }))).toBe(true)
    expect(isImeKeyEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, isComposing: false }))).toBe(true)
  })

  it("allows ordinary Enter and Escape", () => {
    expect(isImeKeyEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13 }))).toBe(false)
    expect(isImeKeyEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27 }))).toBe(false)
  })
})
