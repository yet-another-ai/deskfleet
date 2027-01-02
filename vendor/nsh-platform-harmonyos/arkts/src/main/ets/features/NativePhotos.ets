import { abilityAccessCtrl, bundleManager, common, Permissions } from "@kit.AbilityKit";
import { dataSharePredicates, preferences } from "@kit.ArkData";
import { fileIo as fs } from "@kit.CoreFileKit";
import { image } from "@kit.ImageKit";
import { photoAccessHelper } from "@kit.MediaLibraryKit";
import {
  PhotosAccessReply,
  PhotosAssetItem,
  PhotosDriver,
  PhotosReadReply,
  PhotosRecentReply,
} from "../core/NshRuntimeTypes";

const READ_IMAGEVIDEO: Permissions = "ohos.permission.READ_IMAGEVIDEO";
const PHOTOS_SYSCAP = "SystemCapability.FileManagement.PhotoAccessHelper.Core";
const PREFS_NAME = "nsh-photos";
const PREF_KEY_ASKED = "asked";
const PERMISSION_DENIED_CODE = 201;
const FS_EACCES_CODE = 13900012;
const FS_INVALID_ARG_CODE = 13900020;
const CAPABILITY_UNSUPPORTED_CODE = 801;
const DEFAULT_THUMBNAIL_QUALITY = 90;

// At most one live `NativePhotos` instance owns the process-wide
// `DEFAULT_PHOTO_URI` change listener at a time (e.g. across multi-window
// 2in1 sessions).
let activePhotoObserver: NativePhotos | undefined = undefined;
const permissionSubscribers: Set<NativePhotos> = new Set();
let sharedPermChangeCallback:
  | ((info: abilityAccessCtrl.PermissionStateChangeInfo) => void)
  | undefined = undefined;

class PhotosQueryError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

interface ErrorCarrier {
  code?: number;
  message?: string;
}

function extractErrorCode(error: Object | undefined | null): number | undefined {
  if (error === undefined || error === null || typeof error !== "object") {
    return undefined;
  }
  const code = (error as ErrorCarrier).code;
  return typeof code === "number" && Number.isFinite(code) ? Math.trunc(code) : undefined;
}

function extractErrorMessage(error: Object | undefined | null, fallback: string): string {
  if (error !== undefined && error !== null && typeof error === "object") {
    const message = (error as ErrorCarrier).message;
    if (typeof message === "string" && message.trim().length > 0) {
      return message;
    }
  }
  const raw = error === undefined || error === null ? "" : String(error);
  return raw.trim().length > 0 ? raw : fallback;
}

function isPermissionDeniedCode(code?: number): boolean {
  return code === PERMISSION_DENIED_CODE || code === FS_EACCES_CODE;
}

function classifyErrorKind(code?: number): string {
  if (isPermissionDeniedCode(code)) {
    return "denied";
  }
  if (code === CAPABILITY_UNSUPPORTED_CODE) {
    return "unavailable";
  }
  return "failed";
}

function detectPhotosAvailable(): boolean {
  try {
    if (!canIUse(PHOTOS_SYSCAP)) {
      return false;
    }
    const info = bundleManager.getBundleInfoForSelfSync(
      bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_REQUESTED_PERMISSION,
    );
    const details = info?.reqPermissionDetails;
    if (!Array.isArray(details)) {
      return false;
    }
    for (let i = 0; i < details.length; i++) {
      if (details[i]?.name === READ_IMAGEVIDEO) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function querySelfPermissionStatus(): abilityAccessCtrl.PermissionStatus | undefined {
  try {
    const atManager = abilityAccessCtrl.createAtManager();
    if (typeof atManager.getSelfPermissionStatus === "function") {
      return atManager.getSelfPermissionStatus(READ_IMAGEVIDEO);
    }
  } catch {}
  return undefined;
}

function readPhotosAsked(context: common.UIAbilityContext): boolean {
  try {
    const store = preferences.getPreferencesSync(context, { name: PREFS_NAME });
    return store.getSync(PREF_KEY_ASKED, false) === true;
  } catch {
    return false;
  }
}

async function persistPhotosAsked(context: common.UIAbilityContext): Promise<void> {
  try {
    const store = preferences.getPreferencesSync(context, { name: PREFS_NAME });
    store.putSync(PREF_KEY_ASKED, true);
    await store.flush();
  } catch {}
}

function safeAssetNumber(asset: photoAccessHelper.PhotoAsset, key: string): number {
  try {
    const value = asset.get(key);
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.trunc(value);
    }
    if (typeof value === "string") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return Math.trunc(parsed);
      }
    }
  } catch {}
  return 0;
}

function assetDisplayName(asset: photoAccessHelper.PhotoAsset, fallback: string): string {
  const name = asset.displayName;
  return typeof name === "string" && name.length > 0 ? name : fallback;
}

export class NativePhotos implements PhotosDriver {
  private readonly context: common.UIAbilityContext;
  private readonly onChange: () => void;
  private readonly onStateSync?: (asked?: boolean, observing?: boolean) => void;
  private readonly available: boolean;
  private asked: boolean;
  private helper?: photoAccessHelper.PhotoAccessHelper;
  private changeCallback?: (changeData: photoAccessHelper.ChangeData) => void;
  private pendingAccess?: Promise<PhotosAccessReply>;
  private readonly activeRequests: Set<number> = new Set();
  private readonly cancelledRequests: Set<number> = new Set();
  private inFlight: number = 0;
  private closed: boolean = false;

  constructor(
    context: common.UIAbilityContext,
    onChange: () => void,
    onStateSync?: (asked?: boolean, observing?: boolean) => void,
  ) {
    this.context = context;
    this.onChange = onChange;
    this.onStateSync = onStateSync;
    let available = detectPhotosAvailable();
    let asked = false;
    if (available) {
      const status = querySelfPermissionStatus();
      if (status === abilityAccessCtrl.PermissionStatus.INVALID) {
        available = false;
      } else if (
        status === abilityAccessCtrl.PermissionStatus.DENIED ||
        status === abilityAccessCtrl.PermissionStatus.RESTRICTED
      ) {
        asked = true;
      } else if (status === abilityAccessCtrl.PermissionStatus.NOT_DETERMINED) {
        asked = false;
      } else {
        asked = readPhotosAsked(context);
      }
    }
    this.available = available;
    this.asked = asked;
    if (this.available) {
      this.subscribePermissionChanges();
    }
  }

  isAvailable(): boolean {
    return this.available;
  }

  hasAsked(): boolean {
    return this.asked;
  }

  private getHelper(): photoAccessHelper.PhotoAccessHelper {
    if (this.helper === undefined) {
      this.helper = photoAccessHelper.getPhotoAccessHelper(this.context);
    }
    return this.helper;
  }

  private beginInFlight(): void {
    this.inFlight += 1;
  }

  private endInFlight(): void {
    if (this.inFlight > 0) {
      this.inFlight -= 1;
    }
    if (this.closed && this.inFlight === 0) {
      this.releaseHelperNow();
    }
  }

  private releaseHelperNow(): void {
    const helper = this.helper;
    if (helper === undefined) {
      return;
    }
    this.helper = undefined;
    try {
      helper.release().catch((): void => {});
    } catch {}
  }

  private isRequestCancelled(requestId: number): boolean {
    return this.closed || (requestId > 0 && this.cancelledRequests.has(requestId));
  }

  cancel(requestId: number): void {
    if (requestId > 0 && this.activeRequests.has(requestId)) {
      this.cancelledRequests.add(requestId);
    }
  }

  private notifyObserverOwned(): void {
    if (!this.closed) {
      this.onStateSync?.(undefined, true);
    }
  }

  // Returns:
  // - `true` when `this` owns the active process-wide observer,
  // - `undefined` when another live `NativePhotos` instance already owns it,
  // - `false` when registration failed or this instance cannot observe.
  private ensureObserverRegistered(syncExistingOwner: boolean): boolean | undefined {
    if (this.closed || !this.available) {
      return false;
    }
    if (this.changeCallback !== undefined) {
      return true;
    }
    if (
      activePhotoObserver !== undefined &&
      activePhotoObserver !== this &&
      !activePhotoObserver.closed
    ) {
      if (syncExistingOwner) {
        activePhotoObserver.notifyObserverOwned();
      }
      return undefined;
    }
    try {
      const phHelper = this.getHelper();
      const callback = (_changeData: photoAccessHelper.ChangeData): void => {
        if (!this.closed) {
          this.onChange();
        }
      };
      phHelper.registerChange(
        photoAccessHelper.DefaultChangeUri.DEFAULT_PHOTO_URI,
        true,
        callback,
      );
      this.changeCallback = callback;
      activePhotoObserver = this;
      return true;
    } catch (error) {
      console.warn(
        `NSH photos registerChange: ${extractErrorMessage(error as Object, String(error))}`,
      );
      return false;
    }
  }

  private stopObserving(): void {
    const callback = this.changeCallback;
    this.changeCallback = undefined;
    if (activePhotoObserver === this) {
      activePhotoObserver = undefined;
    }
    if (callback !== undefined && this.helper !== undefined) {
      try {
        this.helper.unRegisterChange(
          photoAccessHelper.DefaultChangeUri.DEFAULT_PHOTO_URI,
          callback,
        );
      } catch {}
    }
  }

  observe(): boolean {
    return this.ensureObserverRegistered(true) !== false;
  }

  private subscribePermissionChanges(): void {
    if (this.closed || !this.available) {
      return;
    }
    permissionSubscribers.add(this);
    if (sharedPermChangeCallback !== undefined) {
      return;
    }
    try {
      const atManager = abilityAccessCtrl.createAtManager();
      if (typeof atManager.on !== "function") {
        return;
      }
      const callback = (info: abilityAccessCtrl.PermissionStateChangeInfo): void => {
        if (info?.permissionName !== READ_IMAGEVIDEO) {
          return;
        }
        permissionSubscribers.forEach((subscriber: NativePhotos): void => {
          subscriber.handlePermissionStateChange(info);
        });
      };
      atManager.on("selfPermissionStateChange", [READ_IMAGEVIDEO], callback);
      sharedPermChangeCallback = callback;
    } catch {}
  }

  private handlePermissionStateChange(info: abilityAccessCtrl.PermissionStateChangeInfo): void {
    if (this.closed) {
      return;
    }
    if (info.change === abilityAccessCtrl.PermissionStateChangeType.PERMISSION_GRANTED_OPER) {
      if (this.changeCallback === undefined) {
        const observing = this.ensureObserverRegistered(false);
        if (observing !== undefined) {
          this.onStateSync?.(undefined, observing);
        }
      }
    } else if (
      info.change === abilityAccessCtrl.PermissionStateChangeType.PERMISSION_REVOKED_OPER
    ) {
      const owned = activePhotoObserver === this;
      if (owned) {
        this.stopObserving();
      }
      const status = querySelfPermissionStatus();
      if (status === abilityAccessCtrl.PermissionStatus.NOT_DETERMINED) {
        this.asked = false;
      } else if (
        status === abilityAccessCtrl.PermissionStatus.DENIED ||
        status === abilityAccessCtrl.PermissionStatus.RESTRICTED
      ) {
        this.asked = true;
      }
      this.onStateSync?.(this.asked, owned ? false : undefined);
    }
  }

  private unsubscribePermissionChanges(): void {
    permissionSubscribers.delete(this);
    if (permissionSubscribers.size > 0 || sharedPermChangeCallback === undefined) {
      return;
    }
    const callback = sharedPermChangeCallback;
    sharedPermChangeCallback = undefined;
    try {
      const atManager = abilityAccessCtrl.createAtManager();
      if (typeof atManager.off === "function") {
        atManager.off("selfPermissionStateChange", [READ_IMAGEVIDEO], callback);
      }
    } catch {}
  }

  syncPermissionState(): void {
    if (this.closed || !this.available) {
      return;
    }
    const status = querySelfPermissionStatus();
    if (status === undefined) {
      return;
    }
    if (status === abilityAccessCtrl.PermissionStatus.GRANTED) {
      if (this.changeCallback !== undefined) {
        return;
      }
      const observing = this.ensureObserverRegistered(false);
      if (observing !== undefined) {
        this.onStateSync?.(undefined, observing);
      }
      return;
    }
    let nextAsked = this.asked;
    if (status === abilityAccessCtrl.PermissionStatus.NOT_DETERMINED) {
      nextAsked = false;
    } else if (
      status === abilityAccessCtrl.PermissionStatus.DENIED ||
      status === abilityAccessCtrl.PermissionStatus.RESTRICTED
    ) {
      nextAsked = true;
    }
    const owned = activePhotoObserver === this;
    if (owned) {
      this.stopObserving();
    }
    if (nextAsked !== this.asked || owned) {
      this.asked = nextAsked;
      this.onStateSync?.(this.asked, owned ? false : undefined);
    }
  }

  private async performRequestAccess(): Promise<PhotosAccessReply> {
    try {
      const result = await abilityAccessCtrl
        .createAtManager()
        .requestPermissionsFromUser(this.context, [READ_IMAGEVIDEO]);
      if (this.closed) {
        return { granted: false, asked: this.asked };
      }
      const authResults = result?.authResults;
      const first =
        Array.isArray(authResults) && authResults.length > 0 ? authResults[0] : undefined;
      if (first === 0 || first === -1) {
        this.asked = true;
        await persistPhotosAsked(this.context);
      }
      const granted = first === 0;
      let observing: boolean | undefined = undefined;
      if (granted && !this.closed) {
        observing = this.ensureObserverRegistered(false);
      }
      return { granted, asked: this.asked, observing };
    } catch (error) {
      console.warn(
        `NSH photos requestAccess: ${extractErrorMessage(error as Object, String(error))}`,
      );
      return { granted: false, asked: this.asked };
    }
  }

  async requestAccess(reply: (result: PhotosAccessReply) => void): Promise<void> {
    if (this.closed || !this.available) {
      if (!this.closed) {
        reply({ granted: false, asked: this.asked });
      }
      return;
    }
    if (this.pendingAccess === undefined) {
      this.pendingAccess = this.performRequestAccess().finally((): void => {
        this.pendingAccess = undefined;
      });
    }
    const result = await this.pendingAccess;
    if (!this.closed) {
      reply(result);
    }
  }

  async recent(
    requestId: number,
    limit: number,
    reply: (result: PhotosRecentReply) => void,
  ): Promise<void> {
    if (this.closed) {
      return;
    }
    if (!this.available) {
      reply({
        errorKind: "unavailable",
        errorMessage: "there is no photo library to read here",
      });
      return;
    }
    const clampedLimit = Math.max(1, Math.min(1000, Math.trunc(limit)));
    if (requestId > 0) {
      this.activeRequests.add(requestId);
    }
    this.beginInFlight();
    let fetchResult: photoAccessHelper.FetchResult<photoAccessHelper.PhotoAsset> | undefined =
      undefined;
    try {
      const phHelper = this.getHelper();
      const predicates = new dataSharePredicates.DataSharePredicates();
      predicates.equalTo(
        photoAccessHelper.PhotoKeys.PHOTO_TYPE,
        photoAccessHelper.PhotoType.IMAGE,
      );
      // Sort by DATE_ADDED rather than DATE_TAKEN: OpenHarmony MediaLibrary derives
      // date_taken from EXIF DateTimeOriginal and leaves it unset (0) on screenshots
      // and downloaded images without EXIF, whereas date_added is always populated
      // on both phones and 2in1 PCs (and matches capture time for camera photos).
      predicates.orderByDesc(photoAccessHelper.PhotoKeys.DATE_ADDED);
      predicates.limit(clampedLimit, 0);
      const fetchOptions: photoAccessHelper.FetchOptions = {
        fetchColumns: [
          photoAccessHelper.PhotoKeys.WIDTH,
          photoAccessHelper.PhotoKeys.HEIGHT,
          photoAccessHelper.PhotoKeys.ORIENTATION,
        ],
        predicates,
      };
      fetchResult = await phHelper.getAssets(fetchOptions);
      if (this.isRequestCancelled(requestId)) {
        return;
      }
      const rawAssets = await fetchResult.getAllObjects();
      if (this.isRequestCancelled(requestId)) {
        return;
      }
      const assets: PhotosAssetItem[] = [];
      for (let i = 0; i < rawAssets.length; i++) {
        const asset = rawAssets[i];
        const uri = typeof asset.uri === "string" ? asset.uri : "";
        if (uri.length === 0) {
          continue;
        }
        assets.push({
          id: uri,
          width: safeAssetNumber(asset, photoAccessHelper.PhotoKeys.WIDTH),
          height: safeAssetNumber(asset, photoAccessHelper.PhotoKeys.HEIGHT),
          orientation: safeAssetNumber(asset, photoAccessHelper.PhotoKeys.ORIENTATION),
        });
      }
      reply({ assets });
    } catch (error) {
      if (this.isRequestCancelled(requestId)) {
        return;
      }
      const code = extractErrorCode(error as Object);
      reply({
        errorCode: code,
        errorKind: classifyErrorKind(code),
        errorMessage: extractErrorMessage(error as Object, "cannot read the photo library"),
      });
    } finally {
      if (fetchResult !== undefined) {
        try {
          fetchResult.close();
        } catch {}
      }
      if (requestId > 0) {
        this.activeRequests.delete(requestId);
        this.cancelledRequests.delete(requestId);
      }
      this.endInFlight();
    }
  }

  private async findImageAsset(uri: string): Promise<photoAccessHelper.PhotoAsset | undefined> {
    if (uri.length === 0) {
      return undefined;
    }
    const phHelper = this.getHelper();
    const predicates = new dataSharePredicates.DataSharePredicates();
    predicates.equalTo(photoAccessHelper.PhotoKeys.URI, uri);
    predicates.equalTo(
      photoAccessHelper.PhotoKeys.PHOTO_TYPE,
      photoAccessHelper.PhotoType.IMAGE,
    );
    let fetchResult: photoAccessHelper.FetchResult<photoAccessHelper.PhotoAsset> | undefined =
      undefined;
    try {
      fetchResult = await phHelper.getAssets({
        fetchColumns: [],
        predicates,
      });
      if (fetchResult.getCount() <= 0) {
        return undefined;
      }
      const asset = await fetchResult.getFirstObject();
      if (
        asset === undefined ||
        asset === null ||
        asset.photoType !== photoAccessHelper.PhotoType.IMAGE
      ) {
        return undefined;
      }
      return asset;
    } catch (error) {
      const code = extractErrorCode(error as Object);
      if (code === FS_INVALID_ARG_CODE) {
        return undefined;
      }
      throw error instanceof Error
        ? error
        : new PhotosQueryError(extractErrorMessage(error as Object, String(error)), code);
    } finally {
      if (fetchResult !== undefined) {
        try {
          fetchResult.close();
        } catch {}
      }
    }
  }

  private async deliverAssetFd(
    requestId: number,
    asset: photoAccessHelper.PhotoAsset,
    name: string,
    reply: (result: PhotosReadReply) => void,
  ): Promise<void> {
    if (this.isRequestCancelled(requestId)) {
      return;
    }
    let file: fs.File | undefined = undefined;
    try {
      file = await fs.open(asset.uri, fs.OpenMode.READ_ONLY);
      if (!this.isRequestCancelled(requestId)) {
        // Rust duplicates `file.fd` synchronously via `PickedDescriptor::retain()`
        // before this call returns; `finally` always closes ArkTS's descriptor.
        reply({ fd: file.fd, name });
      }
    } catch (error) {
      if (!this.isRequestCancelled(requestId)) {
        const code = extractErrorCode(error as Object);
        reply({
          errorCode: code,
          errorKind: classifyErrorKind(code),
          errorMessage: extractErrorMessage(error as Object, "the photo cannot be read"),
        });
      }
    } finally {
      if (file !== undefined) {
        try {
          await fs.close(file);
        } catch {
          try {
            fs.closeSync(file);
          } catch {}
        }
      }
    }
  }

  async thumbnail(
    requestId: number,
    id: string,
    maxDimension: number,
    reply: (result: PhotosReadReply) => void,
  ): Promise<void> {
    if (this.closed) {
      return;
    }
    if (!this.available) {
      reply({
        errorKind: "unavailable",
        errorMessage: "there is no photo library to read here",
      });
      return;
    }
    if (requestId > 0) {
      this.activeRequests.add(requestId);
    }
    this.beginInFlight();
    try {
      let asset: photoAccessHelper.PhotoAsset | undefined = undefined;
      try {
        asset = await this.findImageAsset(id);
      } catch (error) {
        if (!this.isRequestCancelled(requestId)) {
          const code = extractErrorCode(error as Object);
          reply({
            errorCode: code,
            errorKind: classifyErrorKind(code),
            errorMessage: extractErrorMessage(error as Object, "the photo cannot be read"),
          });
        }
        return;
      }
      if (this.isRequestCancelled(requestId)) {
        return;
      }
      if (asset === undefined) {
        reply({
          errorKind: "not-found",
          errorMessage: `there is no photo ${id} the app may read`,
        });
        return;
      }
      const name = assetDisplayName(asset, "thumbnail.jpg");
      const dim = Math.max(1, Math.min(2048, Math.trunc(maxDimension)));
      let pixelMap: image.PixelMap | undefined = undefined;
      let packer: image.ImagePacker | undefined = undefined;
      let delivered = false;
      let permissionError: Object | undefined = undefined;
      try {
        pixelMap = await asset.getThumbnail({ width: dim, height: dim });
        if (this.isRequestCancelled(requestId)) {
          return;
        }
        let thumbWidth = 0;
        let thumbHeight = 0;
        try {
          const info = await pixelMap.getImageInfo();
          thumbWidth = info?.size?.width ?? 0;
          thumbHeight = info?.size?.height ?? 0;
        } catch {}
        if (this.isRequestCancelled(requestId)) {
          return;
        }
        const pixels = thumbWidth > 0 && thumbHeight > 0 ? thumbWidth * thumbHeight : dim * dim;
        const bufferSize = Math.min(16 * 1024 * 1024, Math.max(256 * 1024, pixels * 2));
        packer = image.createImagePacker();
        const packed = await packer.packToData(pixelMap, {
          format: "image/jpeg",
          quality: DEFAULT_THUMBNAIL_QUALITY,
          bufferSize,
        });
        if (this.isRequestCancelled(requestId)) {
          return;
        }
        if (packed !== undefined && packed.byteLength > 0) {
          reply({
            bytes: new Uint8Array(packed),
            name,
            width: thumbWidth,
            height: thumbHeight,
          });
          delivered = true;
        }
      } catch (error) {
        const code = extractErrorCode(error as Object);
        if (isPermissionDeniedCode(code)) {
          permissionError = error as Object;
        }
      } finally {
        if (packer !== undefined) {
          try {
            await packer.release();
          } catch {}
        }
        if (pixelMap !== undefined) {
          try {
            await pixelMap.release();
          } catch {}
        }
      }
      if (this.isRequestCancelled(requestId) || delivered) {
        return;
      }
      if (permissionError !== undefined) {
        const code = extractErrorCode(permissionError);
        reply({
          errorCode: code,
          errorKind: "denied",
          errorMessage: extractErrorMessage(permissionError, "permission denied"),
        });
        return;
      }
      // Fallback: open asset fd and downscale/encode as JPEG via Rust
      // `prepare_jpeg_owned` on a worker thread.
      await this.deliverAssetFd(requestId, asset, name, reply);
    } finally {
      if (requestId > 0) {
        this.activeRequests.delete(requestId);
        this.cancelledRequests.delete(requestId);
      }
      this.endInFlight();
    }
  }

  async load(
    requestId: number,
    id: string,
    reply: (result: PhotosReadReply) => void,
  ): Promise<void> {
    if (this.closed) {
      return;
    }
    if (!this.available) {
      reply({
        errorKind: "unavailable",
        errorMessage: "there is no photo library to read here",
      });
      return;
    }
    if (requestId > 0) {
      this.activeRequests.add(requestId);
    }
    this.beginInFlight();
    try {
      let asset: photoAccessHelper.PhotoAsset | undefined = undefined;
      try {
        asset = await this.findImageAsset(id);
      } catch (error) {
        if (!this.isRequestCancelled(requestId)) {
          const code = extractErrorCode(error as Object);
          reply({
            errorCode: code,
            errorKind: classifyErrorKind(code),
            errorMessage: extractErrorMessage(error as Object, "the photo cannot be read"),
          });
        }
        return;
      }
      if (this.isRequestCancelled(requestId)) {
        return;
      }
      if (asset === undefined) {
        reply({
          errorKind: "not-found",
          errorMessage: `there is no photo ${id} the app may read`,
        });
        return;
      }
      const name = assetDisplayName(asset, "photo");
      await this.deliverAssetFd(requestId, asset, name, reply);
    } finally {
      if (requestId > 0) {
        this.activeRequests.delete(requestId);
        this.cancelledRequests.delete(requestId);
      }
      this.endInFlight();
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.cancelledRequests.clear();
    this.activeRequests.clear();
    this.unsubscribePermissionChanges();
    this.stopObserving();
    if (this.inFlight === 0) {
      this.releaseHelperNow();
    }
  }
}
