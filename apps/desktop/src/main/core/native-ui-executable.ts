import { app } from "electron"
import { join, resolve } from "node:path"

export function nativeUiExecutableName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "deskfleet-native-ui.exe" : "deskfleet-native-ui"
}

export function resolveNativeUiExecutable(platform: NodeJS.Platform = process.platform): string {
  const name = nativeUiExecutableName(platform)
  return app.isPackaged
    ? join(process.resourcesPath, "native", name)
    : resolve(app.getAppPath(), "../../target/debug", name)
}
