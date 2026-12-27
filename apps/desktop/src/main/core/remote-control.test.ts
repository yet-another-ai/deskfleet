import { expect, test, vi } from "vitest"
import type { CentralApi, CentralEvent, TeamMember } from "@deskfleet/client/central"
import type { ActiveDesktopController } from "@deskfleet/protocol/control"
import { createRemoteControlPersonResolver, createRemoteControlMiniWindowHost } from "./remote-control.ts"

// The host test supplies its own controller and never opens a native window.
vi.mock("electron", () => ({}))

const controller: ActiveDesktopController = {
  peerId: "peer-1", teamId: "team-1", userId: "user-1", deviceId: "device-1", expiresAt: "2026-12-17T00:00:00.000Z",
}

function central(members: TeamMember[] = [{ userId: "user-1", name: "Ada Lovelace", email: "ada@example.test", role: "member" }]) {
  let emit!: (event: CentralEvent) => void
  const api = {
    members: vi.fn(async (): Promise<TeamMember[]> => members),
    status: vi.fn(async () => ({ serverUrl: "https://fleet.example", user: { id: "self", name: "Self" }, siteAdmin: false })),
    onEvent: vi.fn((listener: (event: CentralEvent) => void) => { emit = listener; return () => {} }),
  } satisfies Pick<CentralApi, "members" | "status" | "onEvent">
  return { api, emit: (event: CentralEvent) => emit(event) }
}

test("resolves controller names from team membership and caches per team until account change", async () => {
  const f = central()
  const resolve = createRemoteControlPersonResolver(f.api)
  await expect(resolve(controller)).resolves.toEqual({ name: "Ada Lovelace", email: "ada@example.test" })
  await expect(resolve({ ...controller, peerId: "peer-2" })).resolves.toEqual({ name: "Ada Lovelace", email: "ada@example.test" })
  expect(f.api.members).toHaveBeenCalledOnce()
  f.emit({ type: "accountChanged" })
  await resolve(controller)
  expect(f.api.members).toHaveBeenCalledTimes(2)
})

test("falls back to the signed-in account and then to an unknown person", async () => {
  const f = central([])
  f.api.status.mockResolvedValue({ serverUrl: "https://fleet.example", user: { id: "user-1", name: "Ada" }, siteAdmin: false })
  await expect(createRemoteControlPersonResolver(f.api)(controller)).resolves.toEqual({ name: "Ada" })
  const g = central([])
  await expect(createRemoteControlPersonResolver(g.api)({ ...controller, userId: "other" })).resolves.toBeUndefined()
})

test("installs the indicator watcher for the local agent lifecycle", () => {
  const f = central()
  let listener!: (controllers: ActiveDesktopController[]) => void
  const localAgent = {
    desktopControllers: [] as ActiveDesktopController[],
    onDesktopControllersChanged: vi.fn((next: (controllers: ActiveDesktopController[]) => void) => { listener = next; return vi.fn() }),
  }
  const update = vi.fn()
  const close = vi.fn()
  const installation = createRemoteControlMiniWindowHost({
    central: f.api,
    localAgent,
    createController: () => ({ update, close }),
  })
  expect(update).toHaveBeenCalledExactlyOnceWith([])
  listener([controller])
  expect(update).toHaveBeenLastCalledWith([controller])
  installation.close()
  expect(close).toHaveBeenCalledOnce()
})
