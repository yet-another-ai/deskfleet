import { app } from "electron"
import { startDesktopHost } from "./core/desktop-host.ts"

// A second launch focuses the running client instead of adding another tray icon.
if (app.requestSingleInstanceLock()) {
  startDesktopHost()
} else {
  app.quit()
}
