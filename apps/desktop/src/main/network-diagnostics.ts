import { testNat } from "@deskfleet/native"
import { stunEndpoint } from "@deskfleet/client/network-diagnostics"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { networkDiagnosticsEvents } from "../shared/ipc-events.ts"
import { t } from "./i18n.ts"
import { getMainIpc, handleApi, type MainIpcContext } from "./ipc.ts"

export function installNetworkDiagnostics(
  central: Pick<HttpCentralClient, "networkConfiguration">,
  ctx: MainIpcContext = getMainIpc(),
): () => void {
  return handleApi(ctx, networkDiagnosticsEvents, {
    testNat: async () => {
      const server = stunEndpoint((await central.networkConfiguration()).stunUrls)
      if (!server) throw new Error(t("developerSettings.noStunServer"))
      return testNat(server)
    },
  })
}
