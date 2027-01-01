import { common, wantConstant } from "@kit.AbilityKit";
import { fileUri } from "@kit.CoreFileKit";
import { UIContext } from "@ohos.arkui.UIContext";
import { createClipboard, createNotifications, createPicker } from "./NshFeatures";
import {
  ClipboardDriver,
  NotificationsDriver,
  PickerDriver,
  SystemReply,
  SystemRequest,
} from "./NshRuntimeTypes";
import { getPlatformProviders } from "../providers/PlatformProviders";

export { SystemReply, SystemRequest };

export class NativeSystem {
  private readonly context: common.UIAbilityContext;
  private readonly clipboard?: ClipboardDriver;
  private readonly notifications?: NotificationsDriver;
  private readonly picker?: PickerDriver;
  private readonly reply: (key: number, event: SystemReply) => void;
  private active: Set<number> = new Set();
  private listening?: number;
  private closed: boolean = false;
  constructor(
    ui: UIContext,
    context: common.UIAbilityContext,
    reply: (key: number, event: SystemReply) => void,
  ) {
    this.context = context;
    this.clipboard = createClipboard(ui);
    this.notifications = createNotifications(context);
    this.picker = createPicker();
    this.reply = reply;
  }
  setColorMode(_mode: ThemeColorMode): void {}
  async execute(key: number, request: SystemRequest): Promise<void> {
    if (this.closed) {
      return;
    }
    this.active.add(key);
    const reply = (event: SystemReply): void => {
      if (!this.closed && this.active.has(key)) {
        try {
          this.reply(key, event);
        } catch (error) {
          this.clipboard?.closePastedFiles(event.pastedFiles);
          throw error instanceof Error ? error : new Error(String(error));
        }
      } else {
        this.clipboard?.closePastedFiles(event.pastedFiles);
      }
    };
    try {
      if (request.op.startsWith("clipboard-")) {
        reply(
          this.clipboard
            ? await this.clipboard.execute(
                key,
                request.op,
                () => this.active.has(key),
                request.maxBytes,
              )
            : { has: false, denied: true },
        );
      } else if (request.op === "open-pasted-uris") {
        reply(
          this.clipboard
            ? await this.clipboard.openPastedUris(
                request.text ?? "{}",
                () => !this.closed && this.active.has(key),
              )
            : { has: false },
        );
      } else if (request.op === "notification-permission") {
        reply(
          this.notifications
            ? await this.notifications.permission(request.ask ?? false)
            : { permission: "unavailable" },
        );
      } else if (request.op === "notification-show") {
        reply(
          this.notifications
            ? await this.notifications.show(
                request.name ?? "",
                request.title ?? "",
                request.body ?? "",
                request.silent ?? false,
              )
            : { shown: false },
        );
      } else if (request.op === "notification-close") {
        if (this.notifications) {
          await this.notifications.cancel(request.name ?? "");
        }
        reply({} as SystemReply);
      } else if (request.op === "notification-badge") {
        if (this.notifications) {
          await this.notifications.badge(request.count ?? 0);
        }
        reply({} as SystemReply);
      } else if (request.op === "notification-listen") {
        if (this.listening !== undefined) {
          this.active.delete(this.listening);
        }
        this.listening = key;
        this.notifications?.listen(reply);
        return;
      } else if (request.op === "file-open-path") {
        const path = request.uri ?? "";
        const uri = path.includes("://") ? path : fileUri.getUriFromPath(path);
        await this.context.startAbility({
          action: "ohos.want.action.viewData",
          uri,
          flags: wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION,
        });
        reply({} as SystemReply);
      } else if (request.op === "file-reveal-path") {
        const path = request.uri ?? "";
        const uri = path.includes("://") ? path : fileUri.getUriFromPath(path);
        await this.context.startAbility({
          action: "ohos.want.action.viewData",
          uri: "filemanager://openDirectory",
          parameters: {
            fileUri: uri,
          },
        });
        reply({} as SystemReply);
      } else if (request.op === "file-move-to-trash") {
        const path = request.uri ?? "";
        const uri = path.includes("://") ? path : fileUri.getUriFromPath(path);
        const trashedUri = await getPlatformProviders().trash.moveToTrash(this.context, uri, path);
        let trashedPath = trashedUri ?? "";
        if (trashedPath.startsWith("file://")) {
          try {
            trashedPath = new fileUri.FileUri(trashedPath).path;
          } catch {}
        }
        reply({
          files: trashedPath.length > 0 ? JSON.stringify([trashedPath]) : undefined,
        } as SystemReply);
      } else if (request.op === "file-open-dialog") {
        const paths = this.picker
          ? await this.picker.openFileDialog(
              this.context,
              request.count,
              request.name,
              request.paths,
              request.uri,
            )
          : [];
        reply({ files: JSON.stringify(paths) } as SystemReply);
      } else if (request.op === "file-save-dialog") {
        const paths = this.picker
          ? await this.picker.saveFileDialog(
              this.context,
              request.name,
              request.paths,
              request.uri,
            )
          : [];
        reply({ files: JSON.stringify(paths) } as SystemReply);
      } else if (request.op === "open-app-settings") {
        try {
          await this.context.startAbility({
            bundleName: "com.huawei.hmos.settings",
            abilityName: "com.huawei.hmos.settings.MainAbility",
            uri: "application_info_entry",
            parameters: {
              pushParams: this.context.abilityInfo.bundleName,
            },
          });
          reply({ opened: true } as SystemReply);
        } catch {
          reply({ opened: false } as SystemReply);
        }
      } else {
        throw new Error(`unknown system operation: ${request.op}`);
      }
    } catch (error) {
      reply({
        error: String(error),
        code: "ERR_NSH_HOST_ERROR",
        has: false,
        shown: false,
        permission: "unavailable",
      } as SystemReply);
    }
    this.active.delete(key);
  }
  cancel(key: number): void {
    this.active.delete(key);
    this.clipboard?.cancel(key);
    if (this.listening === key) {
      this.notifications?.listen();
      this.listening = undefined;
    }
  }
  close(): void {
    this.closed = true;
    this.active.clear();
    this.clipboard?.close();
    this.notifications?.close();
  }
}
