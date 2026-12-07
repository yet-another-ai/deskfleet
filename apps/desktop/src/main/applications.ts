import type { CentralApi } from "@deskfleet/client/central"
import { openLocalApplication, scanLocalApplications } from "@deskfleet/native"
import { applicationsEvents } from "../shared/ipc-events.ts"
import { LocalApplicationsController, validateOpenWorkspaceRequest } from "./applications-controller.ts"
import { DaemonClient } from "./daemon-client.ts"
import { getMainIpc, handleApi, type MainIpcContext } from "./ipc.ts"

export function installLocalApplications(central: CentralApi, ctx: MainIpcContext = getMainIpc()): () => void {
  const controller = new LocalApplicationsController(central, async () => {
    const daemon = await DaemonClient.connect(() => {}, () => {})
    try { return await daemon.call("centralStatus", {}) }
    finally { daemon.close() }
  }, { scan: scanLocalApplications, open: openLocalApplication })
  return handleApi(ctx, applicationsEvents, {
    scan: () => controller.scan(),
    openWorkspace: value => controller.openWorkspace(validateOpenWorkspaceRequest(value)),
  })
}
