import { abilityAccessCtrl, bundleManager, common } from "@kit.AbilityKit";
import { fileIo as fs, fileUri } from "@kit.CoreFileKit";
import camera from "@ohos.multimedia.camera";
import cameraPicker from "@ohos.multimedia.cameraPicker";
import { CameraDriver, CameraReply, PickedDescriptor } from "../core/NshRuntimeTypes";

export { CameraReply };

const CAMERA_PERMISSION = "ohos.permission.CAMERA";
const PERMISSION_DENIED_CODE = 201;
const CAPABILITY_UNSUPPORTED_CODE = 801;

interface ErrorCarrier {
  code?: number;
  message?: string;
}

function extractErrorCode(error: Object | undefined | null): number | undefined {
  if (error === undefined || error === null || typeof error !== "object") {
    return undefined;
  }
  const code = (error as ErrorCarrier).code;
  return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}

function formatError(error: Object | undefined | null): string {
  if (error === undefined || error === null) {
    return String(error);
  }
  if (typeof error === "object") {
    const carrier = error as ErrorCarrier;
    const code =
      typeof carrier.code === "number" && Number.isFinite(carrier.code) ? carrier.code : undefined;
    const message =
      typeof carrier.message === "string" && carrier.message.length > 0
        ? carrier.message
        : undefined;
    if (code !== undefined && message !== undefined) {
      return `${code}: ${message}`;
    }
    if (code !== undefined) {
      return `code ${code}`;
    }
    if (message !== undefined) {
      return message;
    }
  }
  return String(error);
}

/**
 * Returns whether OpenHarmony's system camera capability is supported on this device.
 */
export function isCameraPickerAvailable(): boolean {
  try {
    return canIUse("SystemCapability.Multimedia.Camera.Core");
  } catch {
    return false;
  }
}

interface CameraPermissionOutcome {
  allowed: boolean;
  phase?: string;
  error?: string;
}

/**
 * Ensures `ohos.permission.CAMERA` is granted if (and only if) the app's bundle
 * explicitly declared it in `module.json5` `requestPermissions`.
 *
 * OpenHarmony's system `@ohos.multimedia.cameraPicker` runs out-of-process and
 * needs no camera permission when undeclared; when an app explicitly declares
 * `ohos.permission.CAMERA`, check and request it first, matching Android.
 */
async function ensureDeclaredCameraPermission(
  context: common.UIAbilityContext,
): Promise<CameraPermissionOutcome> {
  let info: bundleManager.BundleInfo;
  try {
    info = bundleManager.getBundleInfoForSelfSync(
      bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_APPLICATION |
        bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_REQUESTED_PERMISSION,
    );
  } catch (error) {
    console.warn(`NSH camera bundle permission check: ${formatError(error as Object)}`);
    return { allowed: false, phase: "failed", error: formatError(error as Object) };
  }
  const details = info.reqPermissionDetails ?? [];
  const declared = details.some(
    (detail: bundleManager.ReqPermissionDetail): boolean => detail.name === CAMERA_PERMISSION,
  );
  if (!declared) {
    return { allowed: true };
  }
  const atManager = abilityAccessCtrl.createAtManager();
  const tokenId = info.appInfo?.accessTokenId;
  if (typeof tokenId === "number" && tokenId > 0) {
    try {
      const status = atManager.checkAccessTokenSync(tokenId, CAMERA_PERMISSION);
      if (status === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED) {
        return { allowed: true };
      }
    } catch {}
  }
  try {
    const granted = await atManager.requestPermissionsFromUser(context, [CAMERA_PERMISSION]);
    if (!Array.isArray(granted.authResults) || granted.authResults.length === 0) {
      return {
        allowed: false,
        phase: "failed",
        error: "camera permission request returned no result",
      };
    }
    const status = granted.authResults[0];
    if (status === 0) {
      return { allowed: true };
    }
    if (status === -1) {
      return { allowed: false, phase: "denied" };
    }
    return {
      allowed: false,
      phase: "failed",
      error: `camera permission request failed (code ${status})`,
    };
  } catch (error) {
    const code = extractErrorCode(error as Object);
    if (code === PERMISSION_DENIED_CODE) {
      return { allowed: false, phase: "denied" };
    }
    if (code === CAPABILITY_UNSUPPORTED_CODE) {
      return { allowed: false, phase: "unavailable" };
    }
    return { allowed: false, phase: "failed", error: formatError(error as Object) };
  }
}

function deliverCapturedFile(
  primaryUri: string | undefined,
  savePath: string,
  live: () => boolean,
  reply: (event: CameraReply) => void,
): void {
  let opened: fs.File | undefined = undefined;
  try {
    if (primaryUri !== undefined && primaryUri.length > 0) {
      try {
        opened = fs.openSync(primaryUri, fs.OpenMode.READ_ONLY);
      } catch (primaryError) {
        let hasFallbackBytes = false;
        try {
          hasFallbackBytes = fs.statSync(savePath).size > 0;
        } catch {}
        if (!hasFallbackBytes) {
          throw primaryError as Error;
        }
        opened = fs.openSync(savePath, fs.OpenMode.READ_ONLY);
      }
    } else {
      opened = fs.openSync(savePath, fs.OpenMode.READ_ONLY);
    }
    const descriptor: PickedDescriptor = {
      fd: opened.fd,
      name: "photo.jpg",
    };
    // Rust retains an independent OwnedFd synchronously before this callback returns.
    if (live()) {
      reply({ phase: "captured", file: descriptor });
    }
  } catch (openError) {
    let savePathReady = false;
    try {
      savePathReady = fs.statSync(savePath).size > 0;
    } catch {}
    if (live()) {
      if (savePathReady) {
        reply({ phase: "captured" });
      } else {
        reply({ phase: "failed", error: formatError(openError as Object) });
      }
    }
  } finally {
    if (opened !== undefined) {
      try {
        fs.closeSync(opened);
      } catch {}
    }
  }
}

export class NativeCamera implements CameraDriver {
  private readonly context: common.UIAbilityContext;
  private readonly activeKeys: Set<number> = new Set();
  private readonly cancelledKeys: Set<number> = new Set();
  private closed: boolean = false;

  constructor(context: common.UIAbilityContext) {
    this.context = context;
  }

  cancel(key: number): void {
    if (this.activeKeys.has(key)) {
      this.cancelledKeys.add(key);
    }
  }

  async takePhoto(
    key: number,
    savePath: string,
    isClosed: () => boolean,
    reply: (event: CameraReply) => void,
  ): Promise<void> {
    const live = (): boolean => !this.closed && !isClosed();
    if (!savePath) {
      if (live()) {
        reply({ phase: "failed", error: "missing camera output path" });
      }
      return;
    }
    this.activeKeys.add(key);
    try {
      const permission = await ensureDeclaredCameraPermission(this.context);
      if (!live()) {
        return;
      }
      if (this.cancelledKeys.has(key)) {
        reply({ phase: "cancelled" });
        return;
      }
      if (!permission.allowed) {
        if (permission.error !== undefined) {
          reply({ phase: permission.phase ?? "denied", error: permission.error });
        } else {
          reply({ phase: permission.phase ?? "denied" });
        }
        return;
      }
      const profile: cameraPicker.PickerProfile = {
        cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK,
        saveUri: fileUri.getUriFromPath(savePath),
      };
      const result = await cameraPicker.pick(
        this.context,
        [cameraPicker.PickerMediaType.PHOTO],
        profile,
      );
      if (!live()) {
        return;
      }
      if (this.cancelledKeys.has(key)) {
        reply({ phase: "cancelled" });
        return;
      }
      if (!result) {
        reply({ phase: "failed", error: "camera picker returned no result" });
        return;
      }
      if (result.resultCode === PERMISSION_DENIED_CODE) {
        reply({ phase: "denied" });
        return;
      }
      if (result.resultCode === CAPABILITY_UNSUPPORTED_CODE) {
        reply({ phase: "unavailable" });
        return;
      }
      if (result.resultCode === -1) {
        reply({ phase: "cancelled" });
        return;
      }
      if (result.resultCode !== 0) {
        reply({ phase: "failed", error: `camera picker failed (code ${result.resultCode})` });
        return;
      }
      const uri = typeof result.resultUri === "string" ? result.resultUri : "";
      if (uri.length > 0) {
        deliverCapturedFile(uri, savePath, live, reply);
        return;
      }
      let savePathHasBytes = false;
      try {
        savePathHasBytes = fs.statSync(savePath).size > 0;
      } catch {}
      if (savePathHasBytes) {
        deliverCapturedFile(undefined, savePath, live, reply);
      } else {
        reply({ phase: "failed", error: "camera picker returned no photo output" });
      }
    } catch (error) {
      if (!live()) {
        return;
      }
      if (this.cancelledKeys.has(key)) {
        reply({ phase: "cancelled" });
        return;
      }
      const code = extractErrorCode(error as Object);
      if (code === PERMISSION_DENIED_CODE) {
        reply({ phase: "denied" });
      } else if (code === CAPABILITY_UNSUPPORTED_CODE) {
        reply({ phase: "unavailable" });
      } else {
        reply({ phase: "failed", error: formatError(error as Object) });
      }
    } finally {
      this.activeKeys.delete(key);
      this.cancelledKeys.delete(key);
    }
  }

  close(): void {
    this.closed = true;
    this.activeKeys.clear();
    this.cancelledKeys.clear();
  }
}
