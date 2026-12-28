import type { BrowserWindow } from "electron"
import type { CentralApi, TeamMember } from "@deskfleet/client/central"
import type { ActiveDesktopController } from "@deskfleet/protocol/control"
import { optional, provide, type Container } from "injeca"
import { centralApiSdkKey } from "../sdk/account.ts"
import type { MainIpcContext } from "./ipc.ts"
import { attachRemoteControlMiniRendererCoreKey, desktopPreferencesCoreKey, localAgentCoreKey, remoteControlMiniIpcCoreKey } from "./keys.ts"
import type { LocalAgentController } from "./local-agent-controller.ts"
import type { DesktopPreferencesStore } from "./preferences-store.ts"
import {
  createRemoteControlMiniController,
  type RemoteControlMiniController,
  type ResolvedRemoteControlPerson,
} from "./remote-control-mini-window.ts"

export interface RemoteControlMiniInstallation {
  close(): void
}

/** Resolves controller user IDs to team-member names through the signed-in account. */
export function createRemoteControlPersonResolver(
  central: Pick<CentralApi, "members" | "status" | "onEvent">,
): (controller: ActiveDesktopController) => Promise<ResolvedRemoteControlPerson | undefined> {
  const teams = new Map<string, Promise<TeamMember[]>>()
  central.onEvent(event => {
    if (event.type === "accountChanged") teams.clear()
  })
  return async controller => {
    try {
      let members = teams.get(controller.teamId)
      if (!members) {
        const request = central.members(controller.teamId)
        teams.set(controller.teamId, request)
        void request.catch(() => { if (teams.get(controller.teamId) === request) teams.delete(controller.teamId) })
        members = request
      }
      const member = (await members).find(item => item.userId === controller.userId)
      if (member) return { name: member.name, ...(member.email ? { email: member.email } : {}) }
    } catch { /* Signed-out or offline hosts still show a generic indicator. */ }
    try {
      const account = await central.status()
      if (account.user?.id === controller.userId) {
        return { name: account.user.name, ...(account.user.email ? { email: account.user.email } : {}) }
      }
    } catch { /* The account status is optional for the fallback label. */ }
    return undefined
  }
}

/** Shows the real Electron indicator whenever the local daemon reports active desktop control. */
export function createRemoteControlMiniWindowHost(options: {
  central: Pick<CentralApi, "members" | "status" | "onEvent">
  localAgent: Pick<LocalAgentController, "desktopControllers" | "onDesktopControllersChanged">
  preferences?: DesktopPreferencesStore
  remoteControlMiniIpc?: () => MainIpcContext
  attachRenderer?: (window: BrowserWindow) => void
  createController?: (resolvePerson: (controller: ActiveDesktopController) => Promise<ResolvedRemoteControlPerson | undefined>) => RemoteControlMiniController
}): RemoteControlMiniInstallation {
  const resolver = createRemoteControlPersonResolver(options.central)
  const controller = (options.createController ?? (resolvePerson => createRemoteControlMiniController({
    resolvePerson,
    ...(options.preferences ? { preferences: options.preferences } : {}),
    ...(options.remoteControlMiniIpc ? { remoteControlMiniIpc: options.remoteControlMiniIpc } : {}),
    ...(options.attachRenderer ? { attachRenderer: options.attachRenderer } : {}),
  })))(resolver)
  const publish = (controllers: ActiveDesktopController[]) => controller.update(controllers)
  publish(options.localAgent.desktopControllers)
  const unsubscribe = options.localAgent.onDesktopControllersChanged(publish)
  return {
    close() {
      unsubscribe()
      controller.close()
    },
  }
}

/** Account-stage unit: mirrors active local-daemon controllers into the host indicator window. */
export function provideRemoteControl(container: Container) {
  return provide(container, "deskfleet:desktop-main:core:remote-control", {
    dependsOn: {
      central: centralApiSdkKey,
      localAgent: localAgentCoreKey,
      remoteControlMiniIpc: remoteControlMiniIpcCoreKey,
      attachRemoteControlMiniRenderer: attachRemoteControlMiniRendererCoreKey,
      preferences: optional(desktopPreferencesCoreKey),
    },
    build({ dependsOn, on }) {
      const host = createRemoteControlMiniWindowHost({
        central: dependsOn.central,
        localAgent: dependsOn.localAgent,
        ...(dependsOn.preferences ? { preferences: dependsOn.preferences.value } : {}),
        remoteControlMiniIpc: dependsOn.remoteControlMiniIpc,
        attachRenderer: dependsOn.attachRemoteControlMiniRenderer,
      })
      on("stop", () => host.close())
      return host
    },
  })
}
