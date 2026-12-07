import { ONBOARDING_PERMISSIONS, type OnboardingPermission } from "@deskfleet/client/onboarding"
import { onboardingEvents } from "../shared/ipc-events.ts"
import { getMainIpc, handleApi, type MainIpcContext } from "./ipc.ts"
import type { OnboardingController } from "./onboarding-controller.ts"

function permission(value: unknown): OnboardingPermission {
  if (!ONBOARDING_PERMISSIONS.includes(value as OnboardingPermission)) throw new Error("Invalid welcome permission")
  return value as OnboardingPermission
}

export function installOnboarding(controller: OnboardingController, ctx: MainIpcContext = getMainIpc()): () => void {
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
