import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test, vi } from "vitest"
import { KeepAwakeController, type KeepAwakeNativeBridge } from "./keep-awake.ts"
import { DesktopPreferencesStore } from "./preferences-store.ts"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

async function fixture(native?: KeepAwakeNativeBridge) {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-keep-awake-"))
  directories.push(directory)
  const preferences = new DesktopPreferencesStore(join(directory, "preferences"))
  let nextId = 0
  const blocker = { start: vi.fn(() => nextId++), stop: vi.fn(() => true) }
  return { path: preferences.path, preferences, blocker, controller: new KeepAwakeController(preferences, blocker, native) }
}

test("defaults off and toggles agent and remote control modes independently", async () => {
  const { preferences, blocker, controller } = await fixture()
  await expect(controller.get()).resolves.toEqual({ agent: false, remoteControl: false })
  expect(blocker.start).not.toHaveBeenCalled()

  await expect(controller.set({ agent: true })).resolves.toEqual({ agent: true, remoteControl: false })
  expect(blocker.start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension")

  await expect(controller.set({ remoteControl: true })).resolves.toEqual({ agent: true, remoteControl: true })
  expect(blocker.stop).toHaveBeenCalledExactlyOnceWith(0)
  expect(blocker.start).toHaveBeenLastCalledWith("prevent-display-sleep")

  // Turning agent off while remoteControl stays on keeps display sleep prevention active.
  await expect(controller.set({ agent: false })).resolves.toEqual({ agent: false, remoteControl: true })
  expect(blocker.start).toHaveBeenCalledTimes(2)

  await expect(controller.set({ remoteControl: false })).resolves.toEqual({ agent: false, remoteControl: false })
  expect(blocker.stop).toHaveBeenLastCalledWith(1)

  await controller.close()
  await expect(new KeepAwakeController(preferences, blocker).get()).resolves.toEqual({ agent: false, remoteControl: false })
})

test("skips native calls while disabled and layers Electron fallback only for uncovered capabilities", async () => {
  const nativeFull = {
    setKeepAwake: vi.fn(async ({ system, display }) => ({ systemActive: system, displayActive: display })),
  }
  const full = await fixture(nativeFull)
  await expect(full.controller.get()).resolves.toEqual({ agent: false, remoteControl: false })
  expect(nativeFull.setKeepAwake).not.toHaveBeenCalled()

  await expect(full.controller.set({ agent: true })).resolves.toEqual({ agent: true, remoteControl: false })
  expect(nativeFull.setKeepAwake).toHaveBeenLastCalledWith({ system: true, display: false })
  expect(full.blocker.start).not.toHaveBeenCalled()

  await expect(full.controller.set({ remoteControl: true })).resolves.toEqual({ agent: true, remoteControl: true })
  expect(nativeFull.setKeepAwake).toHaveBeenLastCalledWith({ system: true, display: true })
  expect(full.blocker.start).not.toHaveBeenCalled()

  await full.controller.close()
  expect(nativeFull.setKeepAwake).toHaveBeenLastCalledWith({ system: false, display: false })

  // Linux-style native bridge: logind covers system sleep, Electron covers display blanking.
  const nativeLinux = {
    setKeepAwake: vi.fn(async ({ system }) => ({ systemActive: system, displayActive: false })),
  }
  const linux = await fixture(nativeLinux)
  await expect(linux.controller.set({ agent: true })).resolves.toEqual({ agent: true, remoteControl: false })
  expect(linux.blocker.start).not.toHaveBeenCalled()
  await expect(linux.controller.set({ remoteControl: true })).resolves.toEqual({ agent: true, remoteControl: true })
  expect(linux.blocker.start).toHaveBeenCalledExactlyOnceWith("prevent-display-sleep")
  await expect(linux.controller.set({ remoteControl: false })).resolves.toEqual({ agent: true, remoteControl: false })
  expect(linux.blocker.stop).toHaveBeenCalledExactlyOnceWith(0)
  await linux.controller.close()
  expect(nativeLinux.setKeepAwake).toHaveBeenLastCalledWith({ system: false, display: false })
})

test("migrates legacy single enabled preference to both modes matching its saved value", async () => {
  const { path, preferences, blocker } = await fixture()
  await mkdir(preferences.directory, { recursive: true })
  await writeFile(join(preferences.directory, "keep-awake.json"), JSON.stringify({ enabled: true }))
  const restored = new KeepAwakeController(preferences, blocker)
  await expect(restored.get()).resolves.toEqual({ agent: true, remoteControl: true })
  expect(blocker.start).toHaveBeenCalledExactlyOnceWith("prevent-display-sleep")
  await restored.close()
  expect(blocker.stop).toHaveBeenCalledExactlyOnceWith(0)

  await writeFile(path, JSON.stringify({ keepAwake: { enabled: false } }))
  const disabled = new KeepAwakeController(preferences, blocker)
  await expect(disabled.get()).resolves.toEqual({ agent: false, remoteControl: false })
  expect(blocker.start).toHaveBeenCalledOnce()
})

test("restores the saved preference at startup and preserves it when quitting", async () => {
  const { path, preferences, blocker, controller } = await fixture()
  await controller.set({ agent: true, remoteControl: false })
  await controller.close()
  await controller.close()
  expect(blocker.stop).toHaveBeenCalledExactlyOnceWith(0)
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ keepAwake: { agent: true, remoteControl: false } })
  const next = new KeepAwakeController(preferences, blocker)
  await expect(next.get()).resolves.toEqual({ agent: true, remoteControl: false })
  expect(blocker.start).toHaveBeenCalledTimes(2)
  expect(blocker.start).toHaveBeenLastCalledWith("prevent-app-suspension")
  await next.close()
  expect(blocker.stop).toHaveBeenLastCalledWith(1)
})

test("a failed save preserves the previous setting and blocker state", async () => {
  const { path, blocker, controller } = await fixture()
  await controller.set({ agent: true, remoteControl: true })
  await rm(path)
  await mkdir(path)
  await expect(controller.set({ remoteControl: false })).rejects.toThrow()
  await expect(controller.get()).resolves.toEqual({ agent: true, remoteControl: true })
  expect(blocker.start).toHaveBeenLastCalledWith("prevent-display-sleep")
  await rm(path, { recursive: true })
  await expect(controller.set({ remoteControl: false })).resolves.toEqual({ agent: true, remoteControl: false })
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ keepAwake: { agent: true, remoteControl: false } })
  await controller.close()
})

test("a failed blocker request rolls back native assertions and leaves saved preference unchanged", async () => {
  const native = {
    setKeepAwake: vi.fn(async () => ({ systemActive: false, displayActive: false })),
  }
  const { path, blocker, controller } = await fixture(native)
  await controller.set({ agent: false, remoteControl: false })
  blocker.start.mockImplementationOnce(() => { throw new Error("Power management unavailable") })
  await expect(controller.set({ remoteControl: true })).rejects.toThrow("Power management unavailable")
  await expect(controller.get()).resolves.toEqual({ agent: false, remoteControl: false })
  expect(native.setKeepAwake).toHaveBeenLastCalledWith({ system: false, display: false })
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ keepAwake: { agent: false, remoteControl: false } })
})

test("invalid persisted settings are reported and can be reloaded", async () => {
  const { path, preferences, blocker, controller } = await fixture()
  await mkdir(preferences.directory, { recursive: true })
  await writeFile(path, JSON.stringify({ keepAwake: { agent: "true", remoteControl: false } }))
  await expect(controller.get()).rejects.toThrow("Invalid Keep Awake settings")
  expect(blocker.start).not.toHaveBeenCalled()
  await writeFile(path, JSON.stringify({ keepAwake: { agent: true, remoteControl: false } }))
  await expect(controller.get()).resolves.toEqual({ agent: true, remoteControl: false })
  await controller.close()
})
