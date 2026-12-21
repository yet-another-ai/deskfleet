import { expect, test, vi } from "vitest"

vi.mock("electron", () => ({
  app: {},
  nativeImage: { createFromPath: vi.fn() },
}))

import {
  runtimeMacDockIconFilename,
  runtimeTrayIconFilename,
  runtimeWindowIconFilename,
} from "./seasonal-icon.ts"

test("desktop runtime icon filenames switch during Christmas week", () => {
  const christmas = new Date(2026, 11, 25, 12, 0, 0)
  const regular = new Date(2026, 11, 27, 0, 0, 0)

  expect(runtimeWindowIconFilename(christmas)).toBe("icon-christmas.png")
  expect(runtimeWindowIconFilename(regular)).toBe("icon.png")

  expect(runtimeMacDockIconFilename(christmas)).toBe("icon-mac-christmas.png")
  expect(runtimeMacDockIconFilename(regular)).toBe("icon-mac.png")

  expect(runtimeTrayIconFilename("darwin", christmas)).toBe("trayTemplate-christmas.png")
  expect(runtimeTrayIconFilename("darwin", regular)).toBe("trayTemplate.png")
  expect(runtimeTrayIconFilename("win32", christmas)).toBe("tray-christmas.png")
  expect(runtimeTrayIconFilename("linux", regular)).toBe("tray.png")
})
