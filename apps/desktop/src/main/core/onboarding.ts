import { join } from "node:path"
import { ONBOARDING_PERMISSIONS, type OnboardingPermission } from "@deskfleet/client/onboarding"
import { openLocalNetworkSettings, requestLocalNetworkAccess } from "@deskfleet/native"
import { invoke, type Container } from "injeca"
import { onboardingEvents } from "../../shared/ipc-events.ts"
import { handleApi, type MainIpcContext } from "./ipc.ts"
import { auvPermissionsCoreKey, keepAwakeCoreKey, localAgentCoreKey, mainIpcCoreKey, windowsDesktopServiceCoreKey } from "./keys.ts"
import { establishedDesktopProfile, OnboardingController } from "./onboarding-controller.ts"

function permission(value: unknown): OnboardingPermission {
  if (!ONBOARDING_PERMISSIONS.includes(value as OnboardingPermission)) throw new Error("Invalid welcome permission")
  return value as OnboardingPermission
}

function bindOnboardingApi(controller: OnboardingController, ctx: MainIpcContext): () => void {
  return handleApi(ctx, onboardingEvents, {
    get: () => controller.get(),
    advanceAccount: () => controller.advanceAccount(),
    setMachineControlEnabled: value => {
      if (typeof value !== "boolean") throw new Error("Machine control setting must be a boolean")
      return controller.setMachineControlEnabled(value)
    },
    permissions: () => controller.permissions(),
    requestPermission: value => controller.requestPermission(permission(value)),
    openLocalNetworkSettings: () => controller.openLocalNetworkSettings(),
    advancePermission: value => controller.advancePermission(permission(value)),
  })
}

export function invokeOnboarding(
  container: Container,
  options: { controller: OnboardingController } | { userData: string; platform: NodeJS.Platform },
): void {
  if ("controller" in options) {
    invoke(container, {
      dependsOn: { ctx: mainIpcCoreKey },
      callback({ ctx }, { on }) { on("stop", bindOnboardingApi(options.controller, ctx)) },
    })
    return
  }
  invoke(container, {
    dependsOn: {
      keepAwake: keepAwakeCoreKey,
      ctx: mainIpcCoreKey,
      localAgent: localAgentCoreKey,
      windowsDesktopService: windowsDesktopServiceCoreKey,
      auv: auvPermissionsCoreKey,
    },
    async callback(deps, { on }) {
      const controller = new OnboardingController({
        path: join(options.userData, "onboarding.json"),
        platform: options.platform,
        localAgent: deps.localAgent,
        windowsDesktopService: deps.windowsDesktopService,
        auv: deps.auv,
        localNetwork: { request: requestLocalNetworkAccess, openSettings: openLocalNetworkSettings },
        established: () => establishedDesktopProfile(options.userData),
      })
      on("stop", bindOnboardingApi(controller, deps.ctx))
      await deps.localAgent.initialize({ start: false })
      try {
        const { step } = await controller.get()
        if (step !== "account" && step !== "machineControl") await deps.localAgent.startIfEnabled()
      } catch (error) { console.error(error) }
    },
  })
}
