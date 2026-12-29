import { common } from '@kit.AbilityKit';
import { uniformTypeDescriptor } from '@kit.ArkData';
import { fileUri } from '@kit.CoreFileKit';
import { systemShare } from '@kit.ShareKit';
import { JSObject, PluginCall } from '@yet-another-ai/cap-ohos';
import { OhosFileError, OhosLocalFilesEndpoint } from './LocalFilesEndpoint';
import { ohosFileSystem } from './OhosFileSystem';
import {
  discardShareBatch,
  parseSharedFileInputsJson,
  resolveStagedShareFiles,
  sanitizeShareFileName,
  serializeImportedShareEnvelope,
  SHARE_INBOX_DIR_NAME,
  sweepStaleShareBatches,
} from './ShareInbox';

const SHARE_EXPORT_DIR_NAME: string = 'deskfleet_share_export';
const SHARE_EXPORT_MAX_AGE_MS: number = 60 * 60 * 1000;

interface ShareExportSession {
  directory: string;
  filePath: string;
  handle: number;
  mimeType: string | null;
  name: string;
}

let shareSweepCompleted: boolean = false;

/** Owns per-bridge HarmonyOS local file endpoints and share inbox bridge calls. */
export class OhosFilesBridge {
  private readonly endpoints: Map<string, OhosLocalFilesEndpoint> = new Map<string, OhosLocalFilesEndpoint>();
  private readonly shareExports: Map<string, ShareExportSession> = new Map<string, ShareExportSession>();

  sweepStaleOnce(context: common.UIAbilityContext): void {
    if (shareSweepCompleted) {
      return;
    }
    shareSweepCompleted = true;
    const inboxRoot = `${context.cacheDir}/${SHARE_INBOX_DIR_NAME}`;
    const exportRoot = `${context.cacheDir}/${SHARE_EXPORT_DIR_NAME}`;
    try {
      sweepStaleShareBatches(inboxRoot, ohosFileSystem);
    } catch {
      // Best-effort startup cleanup of stale share batches.
    }
    try {
      sweepStaleShareBatches(exportRoot, ohosFileSystem, SHARE_EXPORT_MAX_AGE_MS);
    } catch {
      // Best-effort startup cleanup of stale share exports.
    }
  }

  open(context: common.UIAbilityContext, call: PluginCall): void {
    const id = call.getString('id');
    if (!id || id.length === 0) {
      call.reject('Missing file endpoint id');
      return;
    }
    const existing = this.endpoints.get(id);
    if (existing !== undefined) {
      this.endpoints.delete(id);
      try {
        existing.close();
      } catch {
        // Ignore cleanup failure for replaced endpoint.
      }
    }
    const documentsRoot = `${context.filesDir}/Documents`;
    const cacheRoot = context.cacheDir;
    const inboxRoot = `${context.cacheDir}/${SHARE_INBOX_DIR_NAME}`;
    try {
      const endpoint = new OhosLocalFilesEndpoint(documentsRoot, cacheRoot, inboxRoot, ohosFileSystem);
      this.endpoints.set(id, endpoint);
      call.resolve();
    } catch (e) {
      this.rejectError(call, e as Error, 'Could not open local file access');
    }
  }

  chooseDirectory(call: PluginCall): void {
    const id = call.getString('id');
    if (!id || !this.endpoints.has(id)) {
      call.reject('Local file access is closed');
      return;
    }
    // External folder picking is unsupported; treat as a cancelled chooser.
    call.resolve(new JSObject().put('value', null));
  }

  call(call: PluginCall): void {
    const id = call.getString('id');
    const method = call.getString('method');
    if (!id || !method) {
      call.reject('Missing file operation');
      return;
    }
    const endpoint = this.endpoints.get(id);
    if (endpoint === undefined) {
      call.reject('Local file access is closed');
      return;
    }
    const paramsObj = call.getObject('params');
    const paramsJson = paramsObj !== null ? paramsObj.toJSONString() : '{}';
    const data = call.getString('data');
    try {
      const replyJson = endpoint.callJson(method, paramsJson, data);
      call.resolve(JSObject.fromJSONString(replyJson));
    } catch (e) {
      this.rejectError(call, e as Error, 'Local file operation failed');
    }
  }

  close(call: PluginCall): void {
    const id = call.getString('id');
    if (id && id.length > 0) {
      const endpoint = this.endpoints.get(id);
      if (endpoint !== undefined) {
        this.endpoints.delete(id);
        try {
          endpoint.close();
        } catch {
          // Ignore teardown error.
        }
      }
    }
    call.resolve();
  }

  shareImport(context: common.UIAbilityContext, call: PluginCall): void {
    const inputs = parseSharedFileInputsJson(call.options.toJSONString());
    if (inputs.length === 0) {
      call.reject('No shared files were provided');
      return;
    }
    const inboxRoot = `${context.cacheDir}/${SHARE_INBOX_DIR_NAME}`;
    try {
      const payload = resolveStagedShareFiles(inputs, inboxRoot, ohosFileSystem);
      call.resolve(JSObject.fromJSONString(serializeImportedShareEnvelope(payload)));
    } catch (e) {
      this.rejectError(call, e as Error, 'Could not import shared files');
    }
  }

  shareDiscard(context: common.UIAbilityContext, call: PluginCall): void {
    const shareId = call.getString('shareId');
    if (!shareId || shareId.length === 0) {
      call.reject('Missing share identifier');
      return;
    }
    const inboxRoot = `${context.cacheDir}/${SHARE_INBOX_DIR_NAME}`;
    try {
      discardShareBatch(shareId, inboxRoot, ohosFileSystem);
      call.resolve();
    } catch (e) {
      this.rejectError(call, e as Error, 'Could not discard shared files');
    }
  }

  shareFileBegin(context: common.UIAbilityContext, call: PluginCall): void {
    const safeName = sanitizeShareFileName(call.getString('name') ?? 'File');
    const explicitMime = call.getString('mimeType');
    const exportRoot = `${context.cacheDir}/${SHARE_EXPORT_DIR_NAME}`;
    let handle: number = -1;
    try {
      sweepStaleShareBatches(exportRoot, ohosFileSystem, SHARE_EXPORT_MAX_AGE_MS);
      const directory = `${exportRoot}/${ohosFileSystem.generateId()}`;
      ohosFileSystem.mkdirp(directory);
      const filePath = `${directory}/${safeName}`;
      handle = ohosFileSystem.openWriteCreate(filePath);
      const exportId = ohosFileSystem.generateId();
      this.shareExports.set(exportId, {
        directory,
        filePath,
        handle,
        mimeType: explicitMime,
        name: safeName,
      });
      call.resolve(new JSObject().put('exportId', exportId));
    } catch (e) {
      if (handle >= 0) {
        try { ohosFileSystem.closeHandle(handle); } catch { /* ignore */ }
      }
      this.rejectError(call, e as Error, 'Could not prepare file for sharing');
    }
  }

  shareFileAppend(call: PluginCall): void {
    const exportId = call.getString('exportId');
    const dataBase64 = call.getString('dataBase64');
    if (!exportId || dataBase64 === null || dataBase64 === undefined) {
      call.reject('Missing share export chunk');
      return;
    }
    const session = this.shareExports.get(exportId);
    if (session === undefined) {
      call.reject('Share export is closed');
      return;
    }
    try {
      ohosFileSystem.writeChunk(session.handle, ohosFileSystem.decodeBase64(dataBase64));
      call.resolve();
    } catch (e) {
      this.rejectError(call, e as Error, 'Could not write share export chunk');
    }
  }

  shareFilePresent(context: common.UIAbilityContext, call: PluginCall): void {
    const exportId = call.getString('exportId');
    if (!exportId) {
      call.reject('Missing share export id');
      return;
    }
    const session = this.shareExports.get(exportId);
    if (session === undefined) {
      call.reject('Share export is closed');
      return;
    }
    this.shareExports.delete(exportId);
    try {
      ohosFileSystem.closeHandle(session.handle);
      const utdId = this.resolveShareUtd(session.name, session.mimeType);
      const shareData = new systemShare.SharedData({
        utd: utdId,
        uri: fileUri.getUriFromPath(session.filePath),
        title: session.name,
      });
      new systemShare.ShareController(shareData).show(context, {
        selectionMode: systemShare.SelectionMode.SINGLE,
        previewMode: systemShare.SharePreviewMode.DETAIL,
      })
        .then((): void => { call.resolve(); })
        .catch((err: Error): void => { this.rejectError(call, err, 'Could not open share sheet'); });
    } catch (e) {
      try { ohosFileSystem.closeHandle(session.handle); } catch { /* ignore */ }
      this.rejectError(call, e as Error, 'Could not prepare file for sharing');
    }
  }

  shareFileAbort(call: PluginCall): void {
    const exportId = call.getString('exportId');
    if (!exportId) {
      call.reject('Missing share export id');
      return;
    }
    const session = this.shareExports.get(exportId);
    if (session === undefined) {
      call.resolve();
      return;
    }
    this.shareExports.delete(exportId);
    try { ohosFileSystem.closeHandle(session.handle); } catch { /* ignore */ }
    try { ohosFileSystem.removeRecursive(session.directory); } catch { /* ignore */ }
    call.resolve();
  }

  private resolveShareUtd(fileName: string, explicitMime: string | null | undefined): string {
    const dot = fileName.lastIndexOf('.');
    if (dot > 0 && dot < fileName.length - 1) {
      try {
        const byExt = uniformTypeDescriptor.getUniformDataTypeByFilenameExtension(fileName.slice(dot).toLowerCase());
        if (byExt && byExt.length > 0) return byExt;
      } catch { /* fall through */ }
    }
    const cleanMime = typeof explicitMime === 'string' ? explicitMime.split(';')[0].trim().toLowerCase() : '';
    if (cleanMime.includes('/') && cleanMime !== 'application/octet-stream') {
      try {
        const byMime = uniformTypeDescriptor.getUniformDataTypeByMIMEType(cleanMime);
        if (byMime && byMime.length > 0) return byMime;
      } catch { /* fall through */ }
      if (cleanMime.startsWith('image/')) return uniformTypeDescriptor.UniformDataType.IMAGE;
    }
    return uniformTypeDescriptor.UniformDataType.FILE;
  }

  dispose(): void {
    this.endpoints.forEach((endpoint: OhosLocalFilesEndpoint): void => {
      try {
        endpoint.close();
      } catch {
        // Ignore teardown error on file endpoint.
      }
    });
    this.endpoints.clear();
    this.shareExports.forEach((session: ShareExportSession): void => {
      try { ohosFileSystem.closeHandle(session.handle); } catch { /* ignore */ }
      try { ohosFileSystem.removeRecursive(session.directory); } catch { /* ignore */ }
    });
    this.shareExports.clear();
  }

  private rejectError(call: PluginCall, error: Error, fallback: string): void {
    if (error instanceof OhosFileError) {
      if (error.code !== null) {
        call.reject(error.message, error.code);
      } else {
        call.reject(error.message);
      }
      return;
    }
    call.reject(error.message ?? fallback);
  }
}
