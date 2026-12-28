import { expect, test } from "vitest"
import {
  createShellScope,
  resolveInitialWindowDescriptor,
} from "./shell-scope.ts"

test("resolves explicit window descriptors from hash on every platform, including Capacitor mobile hosts", () => {
  const chromeless = resolveInitialWindowDescriptor(
    "#/sessions/42?window=chromeless&team=team-7&machine=pad-1",
    { fullPath: "/sessions/42" },
  )
  expect(chromeless).toMatchObject({
    mode: "chromeless",
    path: "/sessions/42",
    fullPath: "/sessions/42?window=chromeless&team=team-7&machine=pad-1",
    teamId: "team-7",
    machineId: "pad-1",
  })

  const fromRoute = resolveInitialWindowDescriptor("#/machines/pad-1/control", {
    fullPath: "/machines/pad-1/control?window=chromeless&machine=pad-1&team=team-7",
  })
  expect(fromRoute).toMatchObject({
    mode: "chromeless",
    path: "/machines/pad-1/control",
    fullPath: "/machines/pad-1/control?window=chromeless&machine=pad-1&team=team-7",
    teamId: "team-7",
    machineId: "pad-1",
  })

  const machine = resolveInitialWindowDescriptor(
    "#/?window=machine&team=team-7&machine=pad-1",
    { fullPath: "/" },
  )
  expect(machine).toMatchObject({
    mode: "machine",
    machineId: "pad-1",
    teamId: "team-7",
  })

  expect(resolveInitialWindowDescriptor("#/sessions/42", { fullPath: "/sessions/42" })).toBeUndefined()
})

test("chromeless shell scope hides global navigation so nested Open in New Window stays gated", () => {
  const scope = createShellScope({
    mode: "chromeless",
    path: "/sessions/42",
    teamId: "team-7",
    machineId: "pad-1",
    windowKey: JSON.stringify(["chromeless", "/sessions/42", "team-7", "pad-1", "", "", ""]),
  })

  expect(scope.chromeless).toBe(true)
  expect(scope.showGlobalNavigation).toBe(false)
  expect(scope.teamId).toBe("team-7")
  expect(scope.machineId).toBe("pad-1")
  expect(scope.isScopedWindowFor({
    mode: "chromeless",
    path: "/sessions/42",
  })).toBe(true)

  const full = createShellScope(undefined)
  expect(full.chromeless).toBe(false)
  expect(full.showGlobalNavigation).toBe(true)
  expect(full.mode).toBe("full")
})
