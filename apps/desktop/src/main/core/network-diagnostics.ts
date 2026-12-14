import { testNat } from "@deskfleet/native"
import { stunEndpoint } from "@deskfleet/client/network-diagnostics"
import { provide, type Container } from "injeca"
import { networkDiagnosticsEvents } from "../../shared/ipc-events.ts"
import { httpCentralSystemKey } from "../sdk/system/index.ts"
import { t } from "./i18n.ts"
import { handleApi } from "./ipc.ts"
import { mainIpcCoreKey } from "./keys.ts"

export function provideNetworkDiagnostics(container: Container) {
  return provide(container, "deskfleet:desktop-main:core:network-diagnostics", {
    dependsOn: { central: httpCentralSystemKey, ctx: mainIpcCoreKey },
    build({ dependsOn: { central, ctx }, effect }) {
      effect(() => handleApi(ctx, networkDiagnosticsEvents, {
        testNat: async () => {
          const server = stunEndpoint((await central.networkConfiguration()).stunUrls)
          if (!server) throw new Error(t("developerSettings.noStunServer"))
          return testNat(server)
        },
      }))
    },
  })
}
