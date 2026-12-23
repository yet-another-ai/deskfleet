export const SHARED_VIRTUAL_ROOT: string = '/@shared';
export const SHARE_INBOX_DIR_NAME: string = 'deskfleet_share_inbox';
export const SHARE_STALE_MAX_AGE_MS: number = 24 * 60 * 60 * 1000;
export const MAX_SHARED_FILES: number = 50;
export const OHOS_SEND_DATA_ACTION: string = 'ohos.want.action.sendData';

const SHARE_ID_PATTERN = /^[0-9a-zA-Z-]{1,64}$/;

export interface SharedFileInput {
  uri: string;
  name: string;
  mimeType: string | null;
}

export interface IncomingShareRecordInput {
  uri: string;
  title: string | null;
  utd: string | null;
}

export interface StagedShareFile {
  uri: string;
  name: string;
  mimeType: string | null;
}

export interface StagedShareBatch {
  shareId: string;
  files: Array<StagedShareFile>;
}

export interface ImportedShareFile {
  id: string;
  name: string;
  size: number;
  mimeType: string | null;
  path: string;
}

export interface ImportedSharePayload {
  id: string;
  createdAt: string;
  files: Array<ImportedShareFile>;
}

export interface ShareFsStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  size: number;
  mtimeMs: number;
  identity: string;
}

export interface UtdMetadata {
  mimeType: string | null;
  extension: string | null;
}

export interface ShareInboxFs {
  lstat(path: string): ShareFsStat | null;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  listDir(path: string): Array<string>;
  rename(from: string, to: string): void;
  removeRecursive(path: string): void;
  copyUriToPath(uri: string, destPath: string): Promise<void>;
  extractUriName(uri: string): string;
  resolveUtdMetadata(utd: string): UtdMetadata;
  generateId(): string;
}

export function isShareWantAction(action: string | null | undefined): boolean {
  return action === OHOS_SEND_DATA_ACTION;
}

export function shouldHandleShareLaunchReason(
  launchReason: number,
  appRecoveryReason: number,
  continuationReason: number,
): boolean {
  return launchReason !== appRecoveryReason && launchReason !== continuationReason;
}

export function validShareIdentifier(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  return SHARE_ID_PATTERN.test(value) ? value : null;
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function sanitizeShareFileName(value: string): string {
  let cleaned = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    const code = value.charCodeAt(i);
    if (ch === '/' || ch === '\\' || ch === ':' || code < 0x20 || code === 0x7f) {
      cleaned += '_';
    } else {
      cleaned += ch;
    }
  }
  let result = cleaned.trim();
  while (result.length > 0 && utf8ByteLength(result) > 180) {
    const last = result.charCodeAt(result.length - 1);
    if (last >= 0xdc00 && last <= 0xdfff && result.length >= 2) {
      result = result.slice(0, result.length - 2);
    } else {
      result = result.slice(0, result.length - 1);
    }
  }
  if (result.length === 0 || result === '.' || result === '..') {
    return 'File';
  }
  return result;
}

export function renamedEntryName(name: string, isDirectory: boolean, index: number): string {
  const dot = isDirectory ? -1 : name.lastIndexOf('.');
  if (dot > 0) {
    return `${name.slice(0, dot)} (${index})${name.slice(dot)}`;
  }
  return `${name} (${index})`;
}

export function unusedShareFileName(requested: string, used: Set<string>): string {
  let candidate = requested;
  let index = 1;
  while (used.has(candidate)) {
    candidate = renamedEntryName(requested, false, index);
    index += 1;
  }
  used.add(candidate);
  return candidate;
}

export function normalizePosixPath(rawPath: string): string {
  const parts = rawPath.split('/');
  const resolved: Array<string> = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.length === 0 || part === '.') {
      continue;
    }
    if (part === '..') {
      if (resolved.length > 0) {
        resolved.pop();
      }
      continue;
    }
    resolved.push(part);
  }
  return `/${resolved.join('/')}`;
}

function stripFileScheme(rawUri: string): string | null {
  const trimmed = rawUri.trim();
  if (trimmed.length === 0 || trimmed.indexOf('\0') >= 0) {
    return null;
  }
  if (trimmed.startsWith('/')) {
    return trimmed;
  }
  if (trimmed.toLowerCase().startsWith('file://')) {
    let rest = trimmed.slice('file://'.length);
    if (!rest.startsWith('/')) {
      const slash = rest.indexOf('/');
      if (slash < 0) {
        return null;
      }
      rest = rest.slice(slash);
    }
    try {
      return decodeURIComponent(rest);
    } catch {
      return null;
    }
  }
  return null;
}

export interface ResolvedInboxPath {
  batchId: string;
  batchDir: string;
  fileName: string;
  filePath: string;
}

export function resolveInboxFilePath(rawUri: string, inboxRoot: string): ResolvedInboxPath | null {
  const rawPath = stripFileScheme(rawUri);
  if (rawPath === null || rawPath.indexOf('\\') >= 0 || rawPath.indexOf('\0') >= 0) {
    return null;
  }
  const rawParts = rawPath.split('/');
  for (let i = 0; i < rawParts.length; i++) {
    if (rawParts[i] === '.' || rawParts[i] === '..') {
      return null;
    }
  }
  const normalizedRoot = normalizePosixPath(inboxRoot);
  const normalizedPath = normalizePosixPath(rawPath);
  const prefix = normalizedRoot === '/' ? '/' : `${normalizedRoot}/`;
  if (!normalizedPath.startsWith(prefix)) {
    return null;
  }
  const relative = normalizedPath.slice(prefix.length);
  const segments = relative.split('/');
  if (segments.length !== 2) {
    return null;
  }
  const batchId = validShareIdentifier(segments[0]);
  const fileName = segments[1];
  if (batchId === null || fileName.length === 0 || fileName === '.' || fileName === '..') {
    return null;
  }
  return {
    batchId,
    batchDir: `${normalizedRoot}/${batchId}`,
    fileName,
    filePath: `${normalizedRoot}/${batchId}/${fileName}`,
  };
}

export function parseSharedFileInputsJson(rawJson: string): Array<SharedFileInput> {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.files)) {
      return [];
    }
    const out: Array<SharedFileInput> = [];
    for (let i = 0; i < parsed.files.length; i++) {
      const item = parsed.files[i];
      if (!item || typeof item !== 'object') {
        continue;
      }
      const record = item as Record<string, unknown>;
      const uri = typeof record.uri === 'string' ? record.uri.trim() : '';
      if (uri.length === 0) {
        continue;
      }
      const name = typeof record.name === 'string' ? record.name : '';
      const mime = typeof record.mimeType === 'string' && record.mimeType.trim().length > 0
        ? record.mimeType.trim()
        : null;
      out.push({ uri, name, mimeType: mime });
    }
    return out;
  } catch {
    return [];
  }
}

export function serializeShareReceivedEvent(files: Array<StagedShareFile>): string {
  const serializedFiles: Array<Record<string, string>> = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const entry: Record<string, string> = {
      uri: file.uri,
      name: file.name,
    };
    if (file.mimeType !== null && file.mimeType.length > 0) {
      entry.mimeType = file.mimeType;
    }
    serializedFiles.push(entry);
  }
  return JSON.stringify({
    title: '',
    texts: [],
    files: serializedFiles,
  });
}

export function serializeImportedShareEnvelope(payload: ImportedSharePayload): string {
  const serializedFiles: Array<Record<string, unknown>> = [];
  for (let i = 0; i < payload.files.length; i++) {
    const file = payload.files[i];
    const entry: Record<string, unknown> = {
      id: file.id,
      name: file.name,
      size: file.size,
      path: file.path,
    };
    if (file.mimeType !== null && file.mimeType.length > 0) {
      entry.mimeType = file.mimeType;
    }
    serializedFiles.push(entry);
  }
  return JSON.stringify({
    share: {
      id: payload.id,
      createdAt: payload.createdAt,
      files: serializedFiles,
    },
  });
}

function appendExtensionIfMissing(fileName: string, extension: string | null): string {
  if (extension === null || fileName.indexOf('.') >= 0) {
    return fileName;
  }
  const cleanExt = extension.trim().replace(/^\.+/, '');
  if (cleanExt.length === 0) {
    return fileName;
  }
  return `${fileName}.${cleanExt}`;
}

/**
 * Copies incoming HarmonyOS Share Kit records directly into `inboxRoot/<shareId>/`
 * (at most one copy), sanitizing and deduplicating filenames.
 */
export async function stageShareRecords(
  records: Array<IncomingShareRecordInput>,
  inboxRoot: string,
  fs: ShareInboxFs,
): Promise<StagedShareBatch | null> {
  const fileRecords: Array<IncomingShareRecordInput> = [];
  for (let i = 0; i < records.length && fileRecords.length < MAX_SHARED_FILES; i++) {
    const uri = records[i].uri.trim();
    if (uri.length > 0) {
      fileRecords.push({
        uri,
        title: records[i].title,
        utd: records[i].utd,
      });
    }
  }
  if (fileRecords.length === 0) {
    return null;
  }

  const normalizedRoot = normalizePosixPath(inboxRoot);
  fs.mkdirp(normalizedRoot);
  const rootStat = fs.lstat(normalizedRoot);
  if (rootStat === null || rootStat.isSymbolicLink || !rootStat.isDirectory) {
    throw new Error('Share inbox directory is unavailable');
  }

  const shareId = fs.generateId();
  if (validShareIdentifier(shareId) === null) {
    throw new Error('Invalid share identifier');
  }
  const batchDir = `${normalizedRoot}/${shareId}`;
  fs.mkdirp(batchDir);

  const usedNames = new Set<string>();
  const staged: Array<StagedShareFile> = [];
  try {
    for (let i = 0; i < fileRecords.length; i++) {
      const record = fileRecords[i];
      const utdMeta = record.utd !== null && record.utd.trim().length > 0
        ? fs.resolveUtdMetadata(record.utd.trim())
        : { mimeType: null, extension: null };
      const uriName = fs.extractUriName(record.uri).trim();
      const titleName = record.title !== null ? record.title.trim() : '';
      let requested = uriName.length > 0 ? uriName : (titleName.length > 0 ? titleName : 'File');
      requested = appendExtensionIfMissing(requested, utdMeta.extension);
      const finalName = unusedShareFileName(sanitizeShareFileName(requested), usedNames);
      const destPath = `${batchDir}/${finalName}`;
      try {
        await fs.copyUriToPath(record.uri, destPath);
      } catch {
        if (fs.exists(destPath)) {
          fs.removeRecursive(destPath);
        }
        continue;
      }
      const stat = fs.lstat(destPath);
      if (stat === null || stat.isSymbolicLink || !stat.isFile) {
        if (fs.exists(destPath)) {
          fs.removeRecursive(destPath);
        }
        continue;
      }
      staged.push({
        uri: destPath,
        name: finalName,
        mimeType: utdMeta.mimeType,
      });
    }
    if (staged.length === 0) {
      fs.removeRecursive(batchDir);
      return null;
    }
    return { shareId, files: staged };
  } catch (error) {
    try {
      fs.removeRecursive(batchDir);
    } catch {
      // Ignore cleanup error after staging failure.
    }
    throw error;
  }
}

/**
 * Validates already-staged inbox files in place (zero extra copies) and exposes them
 * under `/@shared/<shareId>/<name>`. Multi-batch inputs are consolidated via same-FS rename.
 */
export function resolveStagedShareFiles(
  inputs: Array<SharedFileInput>,
  inboxRoot: string,
  fs: ShareInboxFs,
  nowIso?: string,
): ImportedSharePayload {
  if (inputs.length === 0) {
    throw new Error('No shared files were provided');
  }
  if (inputs.length > MAX_SHARED_FILES) {
    throw new Error('Too many shared files');
  }

  const normalizedRoot = normalizePosixPath(inboxRoot);
  const rootStat = fs.lstat(normalizedRoot);
  if (rootStat === null || rootStat.isSymbolicLink || !rootStat.isDirectory) {
    throw new Error('Shared files are no longer available');
  }

  let activeShareId: string | null = null;
  let activeBatchDir: string | null = null;
  const usedNames = new Set<string>();
  const files: Array<ImportedShareFile> = [];
  const mergedDirs = new Set<string>();

  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i];
    const resolved = resolveInboxFilePath(input.uri, normalizedRoot);
    if (resolved === null) {
      continue;
    }
    const batchStat = fs.lstat(resolved.batchDir);
    if (batchStat === null || batchStat.isSymbolicLink || !batchStat.isDirectory) {
      continue;
    }
    const fileStat = fs.lstat(resolved.filePath);
    if (fileStat === null || fileStat.isSymbolicLink || !fileStat.isFile) {
      continue;
    }

    if (activeShareId === null || activeBatchDir === null) {
      activeShareId = resolved.batchId;
      activeBatchDir = resolved.batchDir;
    }

    let finalName = resolved.fileName;
    if (resolved.batchDir !== activeBatchDir) {
      const requested = input.name.trim().length > 0 ? input.name.trim() : resolved.fileName;
      finalName = unusedShareFileName(sanitizeShareFileName(requested), usedNames);
      const movedPath = `${activeBatchDir}/${finalName}`;
      try {
        fs.rename(resolved.filePath, movedPath);
        mergedDirs.add(resolved.batchDir);
      } catch {
        continue;
      }
    } else {
      usedNames.add(finalName);
    }

    const mimeType = input.mimeType !== null && input.mimeType.trim().length > 0
      ? input.mimeType.trim()
      : null;
    files.push({
      id: fs.generateId(),
      name: finalName,
      size: fileStat.size,
      mimeType,
      path: `${SHARED_VIRTUAL_ROOT}/${activeShareId}/${finalName}`,
    });
  }

  mergedDirs.forEach((dir: string): void => {
    try {
      if (fs.listDir(dir).length === 0) {
        fs.removeRecursive(dir);
      }
    } catch {
      // Best-effort cleanup of empty merged directory.
    }
  });

  if (activeShareId === null || files.length === 0) {
    throw new Error('Shared files are no longer available');
  }

  return {
    id: activeShareId,
    createdAt: nowIso ?? new Date().toISOString(),
    files,
  };
}

export function discardShareBatch(shareId: string, inboxRoot: string, fs: ShareInboxFs): void {
  const validId = validShareIdentifier(shareId);
  if (validId === null) {
    throw new Error('Invalid shared file identifier');
  }
  const normalizedRoot = normalizePosixPath(inboxRoot);
  const targetDir = `${normalizedRoot}/${validId}`;
  const stat = fs.lstat(targetDir);
  if (stat === null) {
    return;
  }
  if (stat.isSymbolicLink) {
    throw new Error('Invalid shared file identifier');
  }
  fs.removeRecursive(targetDir);
}

export function sweepStaleShareBatches(
  inboxRoot: string,
  fs: ShareInboxFs,
  maxAgeMs: number = SHARE_STALE_MAX_AGE_MS,
  nowMs: number = Date.now(),
): void {
  const normalizedRoot = normalizePosixPath(inboxRoot);
  const rootStat = fs.lstat(normalizedRoot);
  if (rootStat === null || rootStat.isSymbolicLink || !rootStat.isDirectory) {
    return;
  }
  const entries = fs.listDir(normalizedRoot);
  const cutoff = nowMs - maxAgeMs;
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i];
    if (validShareIdentifier(name) === null) {
      continue;
    }
    const entryPath = `${normalizedRoot}/${name}`;
    const stat = fs.lstat(entryPath);
    if (stat === null || stat.isSymbolicLink || !stat.isDirectory) {
      continue;
    }
    if (stat.mtimeMs < cutoff) {
      try {
        fs.removeRecursive(entryPath);
      } catch {
        // Ignore sweep deletion failure for an individual stale batch.
      }
    }
  }
}
