import { common } from "@kit.AbilityKit";
import { NshTrashProvider } from "./PlatformProviderTypes";

export class HmsTrashProvider implements NshTrashProvider {
  async moveToTrash(
    _context: common.UIAbilityContext,
    uri: string,
    path: string,
  ): Promise<string> {
    if (!canIUse("SystemCapability.FileManagement.FileManagerService.Core")) {
      throw new Error("moving files to trash is not supported on this device");
    }
    const kit = await import("@hms.filemanagement.fileManagerService");
    try {
      return await kit.default.deleteToTrash(uri);
    } catch (err) {
      if (path.startsWith("/data/storage/")) {
        throw new Error(
          `moving app sandbox files to trash is not supported on HarmonyOS (${String(err)})`,
        );
      }
      throw err instanceof Error ? err : new Error(String(err));
    }
  }
}
