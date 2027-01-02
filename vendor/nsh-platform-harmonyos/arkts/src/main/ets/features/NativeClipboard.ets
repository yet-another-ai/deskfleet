import { fileIo as fs } from "@kit.CoreFileKit";
import pasteboard from "@ohos.pasteboard";
import image from "@ohos.multimedia.image";
import util from "@ohos.util";
import { ComponentContent } from "@ohos.arkui.node";
import { UIContext } from "@ohos.arkui.UIContext";
import { ClipboardDriver, ClipboardReply, ExtractedPasteData } from "../core/NshRuntimeTypes";

export { ClipboardReply, ExtractedPasteData };

interface PastedFileDescriptor {
  name: string;
  mime: string;
  size: number;
  fd?: number;
  tooLarge?: boolean;
  data?: string;
}

interface OpenPastedUrisPayload {
  text?: string;
  html?: string | null;
  uris?: string[];
  maxBytes?: number | null;
  image?: string | null;
  tooLarge?: number | null;
}

/** PixelMap PNG encoding budget (applies only to rasterized clipboard images). */
const MAX_IMAGE_BYTES = 48 * 1024 * 1024;

export function closePastedFilesFds(pastedFiles?: string | null): void {
  if (!pastedFiles) {
    return;
  }
  try {
    const items = JSON.parse(pastedFiles) as PastedFileDescriptor[];
    if (!Array.isArray(items)) {
      return;
    }
    const seen = new Set<number>();
    for (const item of items) {
      if (
        item &&
        typeof item.fd === "number" &&
        Number.isInteger(item.fd) &&
        item.fd >= 0 &&
        !seen.has(item.fd)
      ) {
        seen.add(item.fd);
        try {
          fs.closeSync(item.fd);
        } catch {}
      }
    }
  } catch {}
}

async function readPastedFileUri(
  uri: string,
  maxBytes: number | undefined,
  index: number,
): Promise<PastedFileDescriptor | undefined> {
  let handle: fs.File | undefined = undefined;
  try {
    handle = await fs.open(uri, fs.OpenMode.READ_ONLY | fs.OpenMode.NONBLOCK);
    const rawTail = (uri.split(/[?#]/)[0].split("/").pop() ?? `file_${index}`).trim();
    let name = rawTail.length > 0 ? rawTail : `file_${index}`;
    try {
      name = decodeURIComponent(name);
    } catch {}
    const stat = await fs.stat(handle.fd);
    if (!stat.isFile()) {
      return undefined;
    }
    const size = Math.max(0, stat.size);
    if (maxBytes !== undefined && maxBytes >= 0 && size > maxBytes) {
      return { name, mime: "", size, tooLarge: true };
    }
    const dupFile = fs.dup(handle.fd);
    return { name, mime: "", size, fd: dupFile.fd };
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) {
      try {
        await fs.close(handle);
      } catch {}
    }
  }
}

class PasteCancelledError extends Error {
  constructor() {
    super("paste cancelled");
  }
}

async function readRecordMimeText(
  record: pasteboard.PasteDataRecord,
  mimeType: string,
): Promise<string | undefined> {
  try {
    const valid = record.getValidTypes([mimeType]);
    if (!valid.includes(mimeType)) {
      return undefined;
    }
    const value = await record.getData(mimeType);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function extractPasteData(
  data: pasteboard.PasteData,
  maxBytes?: number,
): Promise<ExtractedPasteData> {
  const imageLimit =
    maxBytes !== undefined && maxBytes >= 0
      ? Math.min(maxBytes, MAX_IMAGE_BYTES)
      : MAX_IMAGE_BYTES;
  let text = "";
  let html: string | undefined;
  const uris: string[] = [];
  const pastedFileItems: PastedFileDescriptor[] = [];
  try {
    const count = data.getRecordCount();
    for (let i = 0; i < count; i++) {
      const record = data.getRecord(i);
      if (record.uri && record.uri.startsWith("file:")) {
        uris.push(record.uri);
        const item = await readPastedFileUri(record.uri, maxBytes, i);
        if (item !== undefined) {
          pastedFileItems.push(item);
        }
        // Keep file records as files rather than coercing them into pasted field text (#4638).
        continue;
      }
      if (text.length === 0) {
        if (record.plainText && record.plainText.length > 0) {
          text = record.plainText;
        } else {
          const fallbackText = await readRecordMimeText(record, pasteboard.MIMETYPE_TEXT_PLAIN);
          if (fallbackText !== undefined) {
            text = fallbackText;
          }
        }
      }
      if (!html) {
        if (record.htmlText && record.htmlText.length > 0) {
          html = record.htmlText;
        } else {
          // Multi-MIME records created with `pasteboard.createData(Record)` expose
          // non-default representations (such as HTML alongside plain text) only
          // through `PasteDataRecord.getData(mimeType)`.
          html = await readRecordMimeText(record, pasteboard.MIMETYPE_TEXT_HTML);
        }
      }
    }
  } catch {}
  if (uris.length === 0 && text.length === 0) {
    try {
      text = data.getPrimaryText() ?? "";
    } catch {}
  }
  if (uris.length === 0 && !html) {
    try {
      const primaryHtml = data.getPrimaryHtml();
      if (primaryHtml && primaryHtml.length > 0) {
        html = primaryHtml;
      }
    } catch {}
  }
  const files = uris.length > 0 ? uris.join("\n") : undefined;
  const pastedFiles = pastedFileItems.length > 0 ? JSON.stringify(pastedFileItems) : undefined;
  let imgUri: string | undefined;
  let tooLarge: number | undefined;
  try {
    const pixels = data.getPrimaryPixelMap();
    if (pixels) {
      const packer = image.createImagePacker();
      try {
        const bytes = await packer.packing(pixels, { format: "image/png", quality: 100 });
        if (bytes.byteLength > 0) {
          if (bytes.byteLength <= imageLimit) {
            imgUri = `data:image/png;base64,${new util.Base64Helper().encodeToStringSync(new Uint8Array(bytes))}`;
          } else {
            tooLarge = bytes.byteLength;
          }
        }
      } finally {
        packer.release();
        pixels.release();
      }
    }
  } catch {}
  return { text, html, files, pastedFiles, image: imgUri, tooLarge };
}
class PasteRequest {
  constructor(read: () => void) {
    this.read = read;
  }
  read: () => void;
}
@Builder
function pastePrompt(request: PasteRequest) {
  Column({ space: 16 }) {
    Text("Paste from clipboard").fontSize(20)
    PasteButton({
      icon: PasteIconStyle.LINES,
      text: PasteDescription.PASTE,
      buttonType: ButtonType.Capsule,
    })
      .onClick((_event: ClickEvent, result: PasteButtonOnClickResult) => {
        if (result === PasteButtonOnClickResult.SUCCESS) {
          request.read();
        }
      })
  }
  .padding(24)
  .backgroundColor($r("sys.color.ohos_id_color_dialog_bg"))
  .borderRadius(24);
}
export class NativeClipboard implements ClipboardDriver {
  private readonly ui: UIContext;
  private prompt?: ComponentContent<PasteRequest>;
  private dismiss?: () => void;
  private reading?: number;
  private reads: Promise<void> = Promise.resolve();
  private closed: boolean = false;
  constructor(ui: UIContext) {
    this.ui = ui;
  }
  private async read(): Promise<pasteboard.PasteData> {
    const board = pasteboard.getSystemPasteboard();
    try {
      const data = await board.getData();
      if (data.getRecordCount() > 0 || !board.hasDataSync()) {
        return data;
      }
      throw new Error("clipboard access requires the paste action");
    } catch {
      if (this.closed) {
        throw new Error("clipboard owner is closed");
      }
      // The security component grants this user action clipboard access without
      // a restricted READ_PASTEBOARD permission in the embedding application.
      return new Promise<pasteboard.PasteData>((resolve, reject) => {
        let settled = false;
        const finish = (): void => {
          const prompt = this.prompt;
          this.prompt = undefined;
          this.dismiss = undefined;
          if (prompt) {
            this.ui
              .getPromptAction()
              .closeCustomDialog(prompt)
              .finally(() => prompt.dispose());
          }
        };
        this.dismiss = (): void => {
          if (!settled) {
            settled = true;
            reject(new PasteCancelledError());
            finish();
          }
        };
        const request = new PasteRequest(() => {
          if (settled) {
            return;
          }
          // Start the read inside the granted security-component callback.
          const result = board.getData();
          settled = true;
          result.then(resolve, reject).finally(finish);
        });
        this.prompt = new ComponentContent<PasteRequest>(
          this.ui,
          wrapBuilder(pastePrompt),
          request,
        );
        this.ui
          .getPromptAction()
          .openCustomDialog(this.prompt, {
            autoCancel: true,
            onWillDismiss: () => this.dismiss?.(),
          })
          .catch((error: Error) => {
            if (!settled) {
              settled = true;
              reject(error);
              finish();
            }
          });
      });
    }
  }
  async execute(
    key: number,
    op: string,
    live: () => boolean,
    maxBytes?: number,
  ): Promise<ClipboardReply> {
    if (this.closed) {
      throw new Error("clipboard owner is closed");
    }
    const board = pasteboard.getSystemPasteboard();
    const type =
      op === "clipboard-image"
        ? pasteboard.MIMETYPE_PIXELMAP
        : op === "clipboard-files"
          ? pasteboard.MIMETYPE_TEXT_URI
          : pasteboard.MIMETYPE_TEXT_PLAIN;
    const has = op === "clipboard-paste" ? board.hasDataSync() : board.hasDataType(type);
    if (!has) {
      return { has: false };
    }
    let reply: ClipboardReply = { has: false };
    let failure: Error | undefined;
    // One visible paste prompt per window; a second request waits its turn.
    const work = this.reads.then(async () => {
      try {
        if (this.closed || !live()) {
          throw new Error("clipboard request cancelled");
        }
        this.reading = key;
        const data = await this.read();
        if (op === "clipboard-paste") {
          const rich = await extractPasteData(data, maxBytes);
          if (this.closed || !live()) {
            closePastedFilesFds(rich.pastedFiles);
            throw new Error("clipboard request cancelled");
          }
          reply = {
            has:
              rich.text.length > 0 ||
              rich.html !== undefined ||
              rich.files !== undefined ||
              rich.pastedFiles !== undefined ||
              rich.image !== undefined ||
              rich.tooLarge !== undefined,
            text: rich.text,
            html: rich.html,
            files: rich.files,
            pastedFiles: rich.pastedFiles,
            uri: rich.image,
            tooLarge: rich.tooLarge,
          };
        } else if (op === "clipboard-read") {
          reply = { has: data.hasType(type), text: data.getPrimaryText() ?? "" };
        } else if (op === "clipboard-files") {
          const files: string[] = [];
          for (let i = 0; i < data.getRecordCount(); i++) {
            const uri = data.getRecord(i).uri;
            if (uri?.startsWith("file:")) {
              files.push(uri);
            }
          }
          reply = { has: files.length > 0, files: files.join("\n") };
        } else {
          const pixels = data.getPrimaryPixelMap();
          if (!pixels) {
            reply = { has: false };
            return;
          }
          const packer = image.createImagePacker();
          try {
            const info = await pixels.getImageInfo();
            const bytes = await packer.packing(pixels, { format: "image/png", quality: 100 });
            reply =
              bytes.byteLength > MAX_IMAGE_BYTES
                ? { has: true, tooLarge: bytes.byteLength }
                : {
                    has: true,
                    uri: `data:image/png;base64,${new util.Base64Helper().encodeToStringSync(new Uint8Array(bytes))}`,
                    width: info.size.width,
                    height: info.size.height,
                  };
          } finally {
            packer.release();
            pixels.release();
          }
        }
      } catch (error) {
        if (error instanceof PasteCancelledError) {
          reply = { has: false, denied: true };
        } else {
          failure = new Error(String(error));
        }
      } finally {
        this.reading = undefined;
      }
    });
    this.reads = work;
    await work;
    if (failure) {
      throw failure;
    }
    return reply;
  }
  async openPastedUris(payloadJson: string, live: () => boolean): Promise<ClipboardReply> {
    if (this.closed) {
      throw new Error("clipboard owner is closed");
    }
    let payload: OpenPastedUrisPayload = {};
    try {
      payload = JSON.parse(payloadJson) as OpenPastedUrisPayload;
    } catch {}
    const text = typeof payload.text === "string" ? payload.text : "";
    const html =
      typeof payload.html === "string" && payload.html.length > 0 ? payload.html : undefined;
    const uris: string[] = [];
    if (Array.isArray(payload.uris)) {
      for (const u of payload.uris) {
        if (typeof u === "string" && u.length > 0) {
          uris.push(u);
        }
      }
    }
    const maxBytes =
      typeof payload.maxBytes === "number" &&
      Number.isFinite(payload.maxBytes) &&
      payload.maxBytes >= 0
        ? payload.maxBytes
        : undefined;
    const imgUri =
      typeof payload.image === "string" && payload.image.length > 0 ? payload.image : undefined;
    const tooLarge =
      typeof payload.tooLarge === "number" &&
      Number.isFinite(payload.tooLarge) &&
      payload.tooLarge > 0
        ? payload.tooLarge
        : undefined;
    const pastedFileItems: PastedFileDescriptor[] = [];
    for (let i = 0; i < uris.length; i++) {
      if (this.closed || !live()) {
        closePastedFilesFds(
          pastedFileItems.length > 0 ? JSON.stringify(pastedFileItems) : undefined,
        );
        throw new Error("clipboard request cancelled");
      }
      const uri = uris[i];
      if (uri.startsWith("file:")) {
        const item = await readPastedFileUri(uri, maxBytes, i);
        if (item !== undefined) {
          pastedFileItems.push(item);
        }
      }
    }
    const pastedFiles = pastedFileItems.length > 0 ? JSON.stringify(pastedFileItems) : undefined;
    if (this.closed || !live()) {
      closePastedFilesFds(pastedFiles);
      throw new Error("clipboard request cancelled");
    }
    const files = uris.length > 0 ? uris.join("\n") : undefined;
    return {
      has:
        text.length > 0 ||
        html !== undefined ||
        files !== undefined ||
        pastedFiles !== undefined ||
        imgUri !== undefined ||
        tooLarge !== undefined,
      text,
      html,
      files,
      pastedFiles,
      uri: imgUri,
      tooLarge,
    };
  }
  closePastedFiles(pastedFiles?: string): void {
    closePastedFilesFds(pastedFiles);
  }
  cancel(key: number): void {
    if (this.reading === key) {
      this.dismiss?.();
    }
  }
  close(): void {
    this.closed = true;
    this.dismiss?.();
  }
}
