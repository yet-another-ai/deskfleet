import { testNat } from "@deskfleet/native"
import { stunEndpoint } from "@deskfleet/client/network-diagnostics"
import { invoke, type Container } from "injeca"
import { networkDiagnosticsEvents } from "../../shared/ipc-events.ts"
import { httpCentralSystemKey } from "../sdk/system/index.ts"
import { t } from "./i18n.ts"
import { handleApi } from "./ipc.ts"
import { mainIpcCoreKey } from "./keys.ts"

export function invokeNetworkDiagnostics(container: Container): void {
  invoke(container, {
    dependsOn: { central: httpCentralSystemKey, ctx: mainIpcCoreKey },
    callback({ central, ctx }, { on }) {
      on("stop", handleApi(ctx, networkDiagnosticsEvents, {
        testNat: async () => {
          const server = stunEndpoint((await central.networkConfiguration()).stunUrls)
          if (!server) throw new Error(t("developerSettings.noStunServer"))
          return testNat(server)
        },
      }))
    },
  })
}
