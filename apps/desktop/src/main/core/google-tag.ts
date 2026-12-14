import { provide, type Container } from "injeca"
import { googleTagEvents } from "../../shared/ipc-events.ts"
import { DesktopGoogleTagHost } from "./google-tag-host.ts"
import { DocumentScope, handleApi, senderOf } from "./ipc.ts"
import { mainIpcCoreKey } from "./keys.ts"

export function provideGoogleTag(container: Container) {
  return provide(container, "deskfleet:desktop-main:core:google-tag", {
    dependsOn: { ctx: mainIpcCoreKey },
    build({ dependsOn: { ctx }, on, effect }) {
      const scope = new DocumentScope<DesktopGoogleTagHost>({
        create: () => new DesktopGoogleTagHost(),
        dispose: host => { host.close() },
        closedError: "Google Tag host has closed",
      })
      effect(() => handleApi(ctx, googleTagEvents, { send: message => scope.ensure(senderOf()).send(message) }))
      on("stop", () => scope.close())
    },
  })
}
