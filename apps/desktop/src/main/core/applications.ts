import { openLocalApplication, scanLocalApplications } from "@deskfleet/native"
import { provide, type Container } from "injeca"
import { applicationsEvents } from "../../shared/ipc-events.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { LocalApplicationsController, validateOpenWorkspaceRequest } from "./applications-controller.ts"
import { DaemonClient } from "./daemon-client.ts"
import { handleApi } from "./ipc.ts"
import { mainIpcCoreKey } from "./keys.ts"

export function provideLocalApplications(container: Container) {
  return provide(container, "deskfleet:desktop-main:core:applications", {
    dependsOn: { central: centralApiSdkKey, ctx: mainIpcCoreKey },
    build({ dependsOn: { central, ctx }, effect }) {
      const controller = new LocalApplicationsController(central, async () => {
        const daemon = await DaemonClient.connect(() => {}, () => {})
        try { return await daemon.call("centralStatus", {}) }
        finally { daemon.close() }
      }, { scan: scanLocalApplications, open: openLocalApplication })
      effect(() => handleApi(ctx, applicationsEvents, {
        scan: () => controller.scan(),
        openWorkspace: value => controller.openWorkspace(validateOpenWorkspaceRequest(value)),
      }))
    },
  })
}
