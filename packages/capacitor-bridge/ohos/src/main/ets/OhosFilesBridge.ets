import { common } from '@kit.AbilityKit';
import { JSObject, PluginCall } from '@yet-another-ai/cap-ohos';
import { OhosFileError, OhosLocalFilesEndpoint } from './LocalFilesEndpoint';
import { ohosFileSystem } from './OhosFileSystem';
import {
  discardShareBatch,
  parseSharedFileInputsJson,
  resolveStagedShareFiles,
  serializeImportedShareEnvelope,
  SHARE_INBOX_DIR_NAME,
  sweepStaleShareBatches,
} from './ShareInbox';

let shareSweepCompleted: boolean = false;

/** Owns per-bridge HarmonyOS local file endpoints and share inbox bridge calls. */
export class OhosFilesBridge {
  private readonly endpoints: Map<string, OhosLocalFilesEndpoint> = new Map<string, OhosLocalFilesEndpoint>();

  sweepStaleOnce(context: common.UIAbilityContext): void {
    if (shareSweepCompleted) {
      return;
    }
    shareSweepCompleted = true;
    const inboxRoot = `${context.cacheDir}/${SHARE_INBOX_DIR_NAME}`;
    try {
      sweepStaleShareBatches(inboxRoot, ohosFileSystem);
    } catch {
      // Best-effort startup cleanup of stale share batches.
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
    call.reject('Choosing external folders is not supported on HarmonyOS yet. Use the Documents folder instead.');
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

  dispose(): void {
    this.endpoints.forEach((endpoint: OhosLocalFilesEndpoint): void => {
      try {
        endpoint.close();
      } catch {
        // Ignore teardown error on file endpoint.
      }
    });
    this.endpoints.clear();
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
