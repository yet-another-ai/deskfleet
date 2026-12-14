import { openLocalApplication, scanLocalApplications } from "@deskfleet/native"
import { invoke, type Container } from "injeca"
import { applicationsEvents } from "../../shared/ipc-events.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { LocalApplicationsController, validateOpenWorkspaceRequest } from "./applications-controller.ts"
import { DaemonClient } from "./daemon-client.ts"
import { handleApi } from "./ipc.ts"
import { mainIpcCoreKey } from "./keys.ts"

export function invokeLocalApplications(container: Container): void {
  invoke(container, {
    dependsOn: { central: centralApiSdkKey, ctx: mainIpcCoreKey },
    callback({ central, ctx }, { on }) {
      const controller = new LocalApplicationsController(central, async () => {
        const daemon = await DaemonClient.connect(() => {}, () => {})
        try { return await daemon.call("centralStatus", {}) }
        finally { daemon.close() }
      }, { scan: scanLocalApplications, open: openLocalApplication })
      on("stop", handleApi(ctx, applicationsEvents, {
        scan: () => controller.scan(),
        openWorkspace: value => controller.openWorkspace(validateOpenWorkspaceRequest(value)),
      }))
    },
  })
}
