import { ONBOARDING_PERMISSIONS, type OnboardingPermission } from "@deskfleet/client/onboarding"
import { openLocalNetworkSettings, requestLocalNetworkAccess } from "@deskfleet/native"
import { peek, provide, type Container } from "injeca"
import { onboardingEvents } from "../../shared/ipc-events.ts"
import { handleApi, type MainIpcContext } from "./ipc.ts"
import { auvPermissionsCoreKey, desktopPreferencesCoreKey, keepAwakeCoreKey, localAgentCoreKey, mainIpcCoreKey, windowsDesktopServiceCoreKey } from "./keys.ts"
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

export function provideOnboarding(container: Container, options: { platform: NodeJS.Platform }) {
  const controller = provide(container, "deskfleet:desktop-main:core:onboarding-controller", {
    dependsOn: {
      preferences: desktopPreferencesCoreKey,
      keepAwake: keepAwakeCoreKey, localAgent: localAgentCoreKey,
      windowsDesktopService: windowsDesktopServiceCoreKey, auv: auvPermissionsCoreKey,
    },
    build: ({ dependsOn }) => new OnboardingController({
      preferences: dependsOn.preferences,
      platform: options.platform,
      localAgent: dependsOn.localAgent,
      windowsDesktopService: dependsOn.windowsDesktopService,
      auv: dependsOn.auv,
      localNetwork: { request: requestLocalNetworkAccess, openSettings: openLocalNetworkSettings },
      established: () => establishedDesktopProfile(dependsOn.preferences.directory),
    }),
  })
  const ipc = provide(container, "deskfleet:desktop-main:core:onboarding", {
    dependsOn: { controller, ctx: mainIpcCoreKey },
    async build({ dependsOn, effect }) {
      effect(() => bindOnboardingApi(dependsOn.controller, dependsOn.ctx))
      const agent = peek(container, localAgentCoreKey)
      if (agent.kind === "resolved") {
        await agent.value.initialize({ start: false })
        try {
          const { step } = await dependsOn.controller.get()
          if (step !== "account" && step !== "machineControl") await agent.value.startIfEnabled()
        } catch (error) { console.error(error) }
      }
    },
  })
  return { controller, ipc }
}
