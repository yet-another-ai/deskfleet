import { fileURLToPath } from "node:url"
import { ICAT_ARGUMENT, runIcat } from "@deskfleet/daemon/terminal-images"
import { ASKPASS_ARGUMENT, runAskpass } from "@deskfleet/daemon/terminal-askpass"

// Await routing before Electron becomes ready: the adapter runs in Electron's
// Node mode and must never acquire the client's single-instance lock.
if (process.env.APPIMAGE_EXIT_AFTER_INSTALL === "true") {
  process.exit(0)
}
if (process.argv[2] === ICAT_ARGUMENT) {
  process.exitCode = await runIcat(process.argv.slice(3))
} else if (process.argv[2] === ASKPASS_ARGUMENT) {
  process.exitCode = await runAskpass(process.argv.slice(3), { output: process.stdout, error: process.stderr })
} else {
  const { bundledAdapter, configureAdapterHost } = await import("@deskfleet/daemon/adapters")
  const adapter = bundledAdapter(process.argv)
  if (adapter) {
    await adapter()
  } else {
    // The daemon hosted by this app starts bundled adapters through the same executable.
    configureAdapterHost({
      command: process.execPath,
      args: [fileURLToPath(import.meta.url)],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    })
    await import("./client.ts")
  }
}
