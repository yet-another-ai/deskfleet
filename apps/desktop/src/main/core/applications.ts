import { openLocalApplication, scanLocalApplications } from "@deskfleet/native"
import { provide, type Container } from "injeca"
import { applicationsEvents } from "../../shared/ipc-events.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { LocalApplicationsController, validateOpenWorkspaceRequest } from "./applications-controller.ts"
import { DaemonClient } from "./daemon-client.ts"
import { handleApi } from "./ipc.ts"
import { localAgentCoreKey, mainIpcCoreKey } from "./keys.ts"

export function provideLocalApplications(container: Container) {
  return provide(container, "deskfleet:desktop-main:core:applications", {
    dependsOn: { central: centralApiSdkKey, ctx: mainIpcCoreKey, localAgent: localAgentCoreKey },
    build({ dependsOn: { central, ctx, localAgent }, effect }) {
      const controller = new LocalApplicationsController(central, async () => {
        const daemon = await DaemonClient.connect(() => {}, () => {})
        try { return await daemon.call("centralStatus", {}) }
        finally { daemon.close() }
      }, { scan: scanLocalApplications, open: openLocalApplication }, async () => {
        // Hosted daemon exposes the in-process MachineRuntime; an attached daemon answers over control.
        const hosted = await localAgent.registrations?.listCatalog?.()
        if (hosted) return hosted
        const daemon = await DaemonClient.connect(() => {}, () => {})
        try { return await daemon.call("catalogList", {}) }
        finally { daemon.close() }
      })
      effect(() => handleApi(ctx, applicationsEvents, {
        scan: () => controller.scan(),
        openWorkspace: value => controller.openWorkspace(validateOpenWorkspaceRequest(value)),
      }))
    },
  })
}
