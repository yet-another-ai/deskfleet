import { expect, test } from "vitest"
import {
  applyInterfaceTextScale,
  desktopInterfaceTextScaleHandler,
  INTERFACE_TEXT_SCALE_PROPERTY,
} from "./interface-text-scale.ts"

function fakeRoot() {
  const properties = new Map<string, string>()
  const root = {
    style: {
      setProperty: (name: string, value: string) => { properties.set(name, value) },
      removeProperty: (name: string) => { properties.delete(name) },
      getPropertyValue: (name: string) => properties.get(name) ?? "",
    },
  } as unknown as HTMLElement
  return { root, properties }
}

test("applyInterfaceTextScale scales down and up and clears the custom property at 100% or invalid values", () => {
  const { root, properties } = fakeRoot()
  applyInterfaceTextScale(100, root)
  expect(properties.has(INTERFACE_TEXT_SCALE_PROPERTY)).toBe(false)

  applyInterfaceTextScale(85, root)
  expect(properties.get(INTERFACE_TEXT_SCALE_PROPERTY)).toBe("0.85")

  applyInterfaceTextScale(150, root)
  expect(properties.get(INTERFACE_TEXT_SCALE_PROPERTY)).toBe("1.5")

  applyInterfaceTextScale(100, root)
  expect(properties.has(INTERFACE_TEXT_SCALE_PROPERTY)).toBe(false)

  applyInterfaceTextScale(130, root)
  expect(properties.get(INTERFACE_TEXT_SCALE_PROPERTY)).toBe("1.3")

  for (const invalid of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
    applyInterfaceTextScale(invalid, root)
    expect(properties.has(INTERFACE_TEXT_SCALE_PROPERTY)).toBe(false)
  }
})

test("desktopInterfaceTextScaleHandler enables text scaling only on macOS", () => {
  expect(typeof desktopInterfaceTextScaleHandler("darwin")).toBe("function")
  expect(desktopInterfaceTextScaleHandler("win32")).toBeUndefined()
  expect(desktopInterfaceTextScaleHandler("linux")).toBeUndefined()
  expect(desktopInterfaceTextScaleHandler("web")).toBeUndefined()
})
