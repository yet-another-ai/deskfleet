import { common } from "@kit.AbilityKit";
import { uniformTypeDescriptor } from "@kit.ArkData";
import { window } from "@kit.ArkUI";
import { deviceInfo } from "@kit.BasicServicesKit";
import { fileUri } from "@kit.CoreFileKit";
import type systemShare from "@hms.collaboration.systemShare";
import {
  NshShareAnchor,
  NshShareProvider,
  NshShareRequest,
  NshShareResult,
} from "./PlatformProviderTypes";

const VISUAL_MEDIA_EXTENSIONS: Set<string> = new Set<string>([
  "png",
  "jpg",
  "jpeg",
  "jpe",
  "gif",
  "webp",
  "bmp",
  "svg",
  "ico",
  "tif",
  "tiff",
  "heic",
  "heif",
  "avif",
  "dng",
  "raw",
  "mp4",
  "m4v",
  "mov",
  "avi",
  "mkv",
  "webm",
  "3gp",
  "3g2",
  "mpeg",
  "mpg",
]);

function extractFileExtension(filePath: string): string | undefined {
  const trimmed = filePath.replace(/[/\\]+$/, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) {
    return undefined;
  }
  return base.slice(dot + 1).toLowerCase();
}

function inferFileUtd(filePath: string): string {
  const ext = extractFileExtension(filePath);
  if (ext !== undefined) {
    try {
      const utd = uniformTypeDescriptor.getUniformDataTypeByFilenameExtension(`.${ext}`);
      if (typeof utd === "string" && utd.length > 0 && !utd.startsWith("flex.")) {
        return utd;
      }
    } catch {}
  }
  return uniformTypeDescriptor.UniformDataType.FILE;
}

function isVisualMediaFile(utd: string, filePath: string): boolean {
  if (
    utd === uniformTypeDescriptor.UniformDataType.IMAGE ||
    utd === uniformTypeDescriptor.UniformDataType.VIDEO ||
    utd.startsWith("general.image") ||
    utd.startsWith("general.video")
  ) {
    return true;
  }
  try {
    const descriptor = uniformTypeDescriptor.getTypeDescriptor(utd);
    if (
      descriptor !== null &&
      descriptor !== undefined &&
      (descriptor.belongsTo(uniformTypeDescriptor.UniformDataType.IMAGE) ||
        descriptor.belongsTo(uniformTypeDescriptor.UniformDataType.VIDEO))
    ) {
      return true;
    }
  } catch {}
  const ext = extractFileExtension(filePath);
  return ext !== undefined && VISUAL_MEDIA_EXTENSIONS.has(ext);
}

function isPopupAnchorRequiredDevice(deviceType?: string): boolean {
  const kind = (deviceType ?? "").trim().toLowerCase();
  return kind === "2in1" || kind === "pc" || kind === "desktop" || kind === "tablet" || kind === "pad";
}

async function resolveShareAnchor(
  context: common.UIAbilityContext,
  anchor?: NshShareAnchor,
): Promise<systemShare.ShareControllerAnchor | undefined> {
  if (
    anchor !== undefined &&
    Number.isFinite(anchor.x) &&
    Number.isFinite(anchor.y) &&
    Number.isFinite(anchor.width) &&
    Number.isFinite(anchor.height) &&
    anchor.width >= 0 &&
    anchor.height >= 0
  ) {
    return {
      windowOffset: {
        x: Math.round(anchor.x),
        y: Math.round(anchor.y),
      },
      size: {
        width: Math.max(0, Math.round(anchor.width)),
        height: Math.max(0, Math.round(anchor.height)),
      },
    };
  }
  if (!isPopupAnchorRequiredDevice(deviceInfo.deviceType)) {
    return undefined;
  }
  let rect: window.Rect | undefined = undefined;
  try {
    rect = context.windowStage?.getMainWindowSync().getWindowProperties().windowRect;
  } catch {}
  if (rect === undefined || rect.width <= 0 || rect.height <= 0) {
    try {
      const activeWindow = await window.getLastWindow(context);
      rect = activeWindow.getWindowProperties().windowRect;
    } catch {}
  }
  if (rect !== undefined && rect.width > 0 && rect.height > 0) {
    return {
      windowOffset: {
        x: Math.round(rect.width / 2),
        y: Math.round(rect.height / 2),
      },
      size: { width: 0, height: 0 },
    };
  }
  return undefined;
}

export class HmsShareProvider implements NshShareProvider {
  isAvailable(): boolean {
    return deviceInfo.sdkApiVersion >= 18 && canIUse("SystemCapability.Collaboration.SystemShare");
  }

  async show(
    context: common.UIAbilityContext,
    request: NshShareRequest,
    live: () => boolean,
    onCancel?: (cancel: () => void) => void,
  ): Promise<NshShareResult> {
    const kit = await import("@hms.collaboration.systemShare");
    if (!live()) {
      return { phase: "dismissed" };
    }
    const resolvedAnchor = await resolveShareAnchor(context, request.anchor);
    if (!live()) {
      return { phase: "dismissed" };
    }
    const paths = request.paths ?? [];
    const text = [request.text, request.uri].filter((part?: string): boolean => !!part).join("\n");
    const records: systemShare.SharedRecord[] = [];
    let allVisualMedia = paths.length > 0;
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      const utd = inferFileUtd(path);
      if (allVisualMedia && !isVisualMediaFile(utd, path)) {
        allVisualMedia = false;
      }
      const record: systemShare.SharedRecord = {
        utd,
        uri: fileUri.getUriFromPath(path),
      };
      // Attach title and description only on the first record so multi-file
      // batches (up to 100 files) do not multiply text against HMS's 200 KB
      // SharedData IPC limit (`1003702002`).
      if (i === 0) {
        record.title = request.title;
        record.description = text || undefined;
      }
      records.push(record);
    }
    if (records.length === 0) {
      if (request.uri && !request.text) {
        records.push({
          utd: uniformTypeDescriptor.UniformDataType.HYPERLINK,
          content: request.uri,
          title: request.title,
        });
      } else {
        records.push({
          utd: uniformTypeDescriptor.UniformDataType.PLAIN_TEXT,
          content: text,
          title: request.title,
        });
      }
    }
    const data = new kit.default.SharedData(records[0]);
    for (let i = 1; i < records.length; i++) {
      data.addRecord(records[i]);
    }
    const controller = new kit.default.ShareController(data);
    const options: systemShare.ShareControllerOptions = {
      selectionMode:
        paths.length > 1 ? kit.default.SelectionMode.BATCH : kit.default.SelectionMode.SINGLE,
      previewMode:
        paths.length > 0 && allVisualMedia
          ? kit.default.SharePreviewMode.DETAIL
          : kit.default.SharePreviewMode.DEFAULT,
    };
    if (resolvedAnchor !== undefined) {
      options.anchor = resolvedAnchor;
    }
    return new Promise<NshShareResult>((resolve, reject) => {
      let done = false;
      const complete = (result: NshShareResult, error?: Error): void => {
        if (done) {
          return;
        }
        done = true;
        try {
          controller.off("shareCompleted", shared);
        } catch {}
        try {
          controller.off("dismiss", dismissed);
        } catch {}
        if (error) {
          reject(error);
        } else {
          resolve(result);
        }
      };
      const shared = (event?: systemShare.ShareOperationResult): void => {
        const rawName = event?.targetAbilityInfo?.name;
        const target =
          typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : undefined;
        complete({ phase: "shared", text: target });
      };
      const dismissed = (): void => complete({ phase: "dismissed" });
      onCancel?.(dismissed);
      if (done) {
        return;
      }
      try {
        controller.on("shareCompleted", shared);
        controller.on("dismiss", dismissed);
        controller.show(context, options).catch((error: Error) => complete({}, error));
      } catch (error) {
        complete({}, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
