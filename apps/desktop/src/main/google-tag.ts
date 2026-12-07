import { googleTagEvents } from "../shared/ipc-events.ts"
import { DesktopGoogleTagHost } from "./google-tag-host.ts"
import { DocumentScope, getMainIpc, handleApi, senderOf, type MainIpcContext } from "./ipc.ts"

export function installGoogleTag(ctx: MainIpcContext = getMainIpc()): { close(): Promise<void> } {
  const scope = new DocumentScope<DesktopGoogleTagHost>({
    create: () => new DesktopGoogleTagHost(),
    dispose: host => { host.close() },
    closedError: "Google Tag host has closed",
  })
  const dispose = handleApi(ctx, googleTagEvents, {
    send: message => scope.ensure(senderOf()).send(message),
  })
  return { async close() { dispose(); await scope.close() } }
}
