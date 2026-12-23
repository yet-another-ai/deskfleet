import {
  normalizePosixPath,
  renamedEntryName,
  SHARED_VIRTUAL_ROOT,
  ShareFsStat,
} from './ShareInbox';

export const FILE_CHUNK_BYTES: number = 127 * 1024;
export const FILE_MAX_OPEN_READS: number = 32;
export const MAX_BASE64_CHUNK_CHARS: number = Math.ceil(FILE_CHUNK_BYTES / 3) * 4;
export const DOCUMENTS_VIRTUAL_ROOT: string = '/Documents';

const MAX_SAFE_FILE_INT: number = 9_007_199_254_740_991;

export class OhosFileError extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null = null) {
    super(message);
    this.code = code;
  }
}

export interface OhosFilesFs {
  lstat(path: string): ShareFsStat | null;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  listDir(path: string): Array<string>;
  openRead(path: string): number;
  readChunk(handle: number, offset: number, length: number): Uint8Array;
  closeHandle(handle: number): void;
  openWriteCreate(path: string): number;
  writeChunk(handle: number, data: Uint8Array): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
  removeRecursive(path: string): void;
  encodeBase64(bytes: Uint8Array): string;
  decodeBase64(data: string): Uint8Array;
  generateId(): string;
}

interface ReadSession {
  path: string;
  diskPath: string;
  handle: number;
  size: number;
  modifiedAt: number;
  identity: string;
}

interface WriteHandle {
  handle: number;
  offset: number;
}

interface UploadSession {
  directoryPath: string;
  directoryDiskPath: string;
  requestedName: string;
  name: string;
  isDirectory: boolean;
  conflict: string;
  stageDir: string;
  writes: Map<string, WriteHandle>;
  finished: Set<string>;
}

interface FileEntryPayload {
  path: string;
  name: string;
  kind: 'file' | 'directory';
  size: number;
  modifiedAt: number;
}

function splitRelativeSegments(relativePath: string): Array<string> {
  if (relativePath.length === 0) {
    return [];
  }
  const parts = relativePath.split('/');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (
      part.length === 0 ||
      part === '.' ||
      part === '..' ||
      part.indexOf('\\') >= 0 ||
      part.indexOf(':') >= 0 ||
      part.indexOf('\0') >= 0
    ) {
      throw new OhosFileError('Invalid transfer path');
    }
  }
  return parts;
}

function validateSingleName(name: string): string {
  const parts = splitRelativeSegments(name);
  if (parts.length !== 1) {
    throw new OhosFileError('Invalid file name');
  }
  return parts[0];
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string') {
    throw new OhosFileError(`Missing ${key}`);
  }
  return value;
}

function optionalString(params: Record<string, unknown>, key: string): string | null {
  const value = params[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function requireSafeInt(params: Record<string, unknown>, key: string, max: number = MAX_SAFE_FILE_INT): number {
  const value = params[key];
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > max ||
    Math.trunc(value) !== value
  ) {
    throw new OhosFileError(`Invalid ${key}`);
  }
  return value;
}

function conflictError(message: string = 'A file or folder with this name already exists'): OhosFileError {
  return new OhosFileError(message, 'conflict');
}

/**
 * Local file endpoint for HarmonyOS NEXT.
 * Serves `/Documents` under the app sandbox and mounts the private share inbox
 * as a read-only `/@shared` virtual root hidden from user root listings.
 */
export class OhosLocalFilesEndpoint {
  private readonly fs: OhosFilesFs;
  private readonly documentsRoot: string;
  private readonly sharedRoot: string | null;
  private readonly stagingDir: string;
  private readonly reads: Map<string, ReadSession> = new Map<string, ReadSession>();
  private readonly uploads: Map<string, UploadSession> = new Map<string, UploadSession>();
  private closed: boolean = false;

  constructor(documentsRoot: string, cacheRoot: string, sharedRoot: string | null, fs: OhosFilesFs) {
    this.fs = fs;
    this.documentsRoot = normalizePosixPath(documentsRoot);
    this.sharedRoot = sharedRoot !== null ? normalizePosixPath(sharedRoot) : null;
    this.stagingDir = `${normalizePosixPath(cacheRoot)}/deskfleet-files-${fs.generateId()}`;
    fs.mkdirp(this.documentsRoot);
    fs.mkdirp(this.stagingDir);
    if (this.sharedRoot !== null) {
      fs.mkdirp(this.sharedRoot);
    }
  }

  private checkOpen(): void {
    if (this.closed) {
      throw new OhosFileError('Local file access is closed');
    }
  }

  private resolveNoSymlinkChain(baseDir: string, segments: Array<string>, allowMissingLeaf: boolean): string {
    const baseStat = this.fs.lstat(baseDir);
    if (baseStat === null || baseStat.isSymbolicLink || !baseStat.isDirectory) {
      throw new OhosFileError('Folder access has not been granted');
    }
    let current = baseDir;
    for (let i = 0; i < segments.length; i++) {
      current = `${current}/${segments[i]}`;
      const stat = this.fs.lstat(current);
      if (stat === null) {
        if (allowMissingLeaf && i === segments.length - 1) {
          return current;
        }
        throw new OhosFileError('File no longer exists');
      }
      if (stat.isSymbolicLink) {
        throw new OhosFileError('Symbolic links and special files are not supported');
      }
      if (i < segments.length - 1 && !stat.isDirectory) {
        throw new OhosFileError('A folder is required');
      }
    }
    return current;
  }

  private resolveVirtualPath(virtualPath: string, allowShared: boolean): string {
    if (allowShared && this.sharedRoot !== null && virtualPath.startsWith(`${SHARED_VIRTUAL_ROOT}/`)) {
      const relative = virtualPath.slice(SHARED_VIRTUAL_ROOT.length + 1);
      const parts = splitRelativeSegments(relative);
      if (parts.length === 0) {
        throw new OhosFileError('Invalid transfer path');
      }
      return this.resolveNoSymlinkChain(this.sharedRoot, parts, false);
    }
    if (virtualPath === DOCUMENTS_VIRTUAL_ROOT) {
      return this.resolveNoSymlinkChain(this.documentsRoot, [], false);
    }
    if (virtualPath.startsWith(`${DOCUMENTS_VIRTUAL_ROOT}/`)) {
      const relative = virtualPath.slice(DOCUMENTS_VIRTUAL_ROOT.length + 1);
      const parts = splitRelativeSegments(relative);
      return this.resolveNoSymlinkChain(this.documentsRoot, parts, false);
    }
    throw new OhosFileError('Folder access has not been granted');
  }

  private statToEntry(virtualPath: string, name: string, stat: ShareFsStat): FileEntryPayload {
    if (stat.isSymbolicLink || (!stat.isFile && !stat.isDirectory)) {
      throw new OhosFileError('Symbolic links and special files are not supported');
    }
    return {
      path: virtualPath,
      name,
      kind: stat.isDirectory ? 'directory' : 'file',
      size: stat.isDirectory ? 0 : stat.size,
      modifiedAt: stat.mtimeMs,
    };
  }

  private list(virtualPath: string, strict: boolean): Record<string, unknown> {
    const dirDiskPath = this.resolveVirtualPath(virtualPath, false);
    const dirStat = this.fs.lstat(dirDiskPath);
    if (dirStat === null || dirStat.isSymbolicLink || !dirStat.isDirectory) {
      throw new OhosFileError('A folder is required');
    }
    const childNames = this.fs.listDir(dirDiskPath);
    const entries: Array<FileEntryPayload> = [];
    for (let i = 0; i < childNames.length; i++) {
      const name = childNames[i];
      try {
        validateSingleName(name);
        const childPath = `${dirDiskPath}/${name}`;
        const childStat = this.fs.lstat(childPath);
        if (childStat === null) {
          continue;
        }
        entries.push(this.statToEntry(`${virtualPath}/${name}`, name, childStat));
      } catch (error) {
        if (strict) {
          throw error;
        }
      }
    }
    entries.sort((left: FileEntryPayload, right: FileEntryPayload): number => {
      if (left.kind !== right.kind) {
        return left.kind === 'directory' ? -1 : 1;
      }
      return left.name.toLowerCase().localeCompare(right.name.toLowerCase());
    });
    const lastSlash = virtualPath.lastIndexOf('/');
    const parentPath = virtualPath === DOCUMENTS_VIRTUAL_ROOT ? null : virtualPath.slice(0, lastSlash);
    return {
      path: virtualPath,
      parentPath,
      homePath: DOCUMENTS_VIRTUAL_ROOT,
      roots: [{ path: DOCUMENTS_VIRTUAL_ROOT, name: 'Documents' }],
      entries,
    };
  }

  private openReadSession(params: Record<string, unknown>): ReadSession {
    const virtualPath = requireString(params, 'path');
    const diskPath = this.resolveVirtualPath(virtualPath, true);
    const stat = this.fs.lstat(diskPath);
    if (stat === null) {
      throw new OhosFileError('File no longer exists');
    }
    if (stat.isSymbolicLink || !stat.isFile) {
      throw new OhosFileError('A file is required');
    }
    if (params.modifiedAt !== undefined && requireSafeInt(params, 'modifiedAt') !== stat.mtimeMs) {
      throw new OhosFileError('File changed during transfer');
    }
    const handle = this.fs.openRead(diskPath);
    return {
      path: virtualPath,
      diskPath,
      handle,
      size: stat.size,
      modifiedAt: stat.mtimeMs,
      identity: stat.identity,
    };
  }

  private validateReadSession(session: ReadSession): void {
    const diskPath = this.resolveVirtualPath(session.path, true);
    const stat = this.fs.lstat(diskPath);
    if (
      stat === null ||
      stat.isSymbolicLink ||
      !stat.isFile ||
      stat.size !== session.size ||
      stat.mtimeMs !== session.modifiedAt ||
      stat.identity !== session.identity
    ) {
      throw new OhosFileError('File changed during transfer');
    }
  }

  private read(params: Record<string, unknown>): { value: Record<string, unknown>; data: string } {
    const offset = requireSafeInt(params, 'offset');
    const length = requireSafeInt(params, 'length', FILE_CHUNK_BYTES);
    const requestedPath = requireString(params, 'path');
    const readId = optionalString(params, 'readId');
    let session: ReadSession;
    if (readId === null) {
      session = this.openReadSession(params);
    } else {
      const existing = this.reads.get(readId);
      if (existing === undefined) {
        throw new OhosFileError('Unknown file read');
      }
      session = existing;
    }
    try {
      if (requestedPath !== session.path) {
        throw new OhosFileError('File read path does not match its session');
      }
      if (params.modifiedAt !== undefined && requireSafeInt(params, 'modifiedAt') !== session.modifiedAt) {
        throw new OhosFileError('File changed during transfer');
      }
      this.validateReadSession(session);
      const position = Math.min(offset, session.size);
      const toRead = Math.min(length, session.size - position);
      const chunk = toRead > 0 ? this.fs.readChunk(session.handle, position, toRead) : new Uint8Array(0);
      this.validateReadSession(session);
      return {
        value: { bytes: chunk.byteLength },
        data: this.fs.encodeBase64(chunk),
      };
    } finally {
      if (readId === null) {
        this.fs.closeHandle(session.handle);
      }
    }
  }

  private unusedName(directoryDiskPath: string, requestedName: string, isDirectory: boolean): string {
    let candidate = requestedName;
    let index = 1;
    while (this.fs.exists(`${directoryDiskPath}/${candidate}`)) {
      candidate = renamedEntryName(requestedName, isDirectory, index);
      index += 1;
    }
    return candidate;
  }

  private requireUpload(params: Record<string, unknown>): UploadSession {
    const transferId = requireString(params, 'transferId');
    const upload = this.uploads.get(transferId);
    if (upload === undefined) {
      throw new OhosFileError('Unknown file transfer');
    }
    return upload;
  }

  private stageFilePath(upload: UploadSession, relativePath: string): string {
    const parts = splitRelativeSegments(relativePath);
    if (!upload.isDirectory) {
      if (parts.length !== 0) {
        throw new OhosFileError('Invalid root file path');
      }
      return `${upload.stageDir}/item`;
    }
    if (parts.length === 0) {
      throw new OhosFileError('A file path is required');
    }
    return `${upload.stageDir}/item/${parts.join('/')}`;
  }

  private removeUpload(transferId: string): void {
    const upload = this.uploads.get(transferId);
    if (upload === undefined) {
      return;
    }
    this.uploads.delete(transferId);
    upload.writes.forEach((entry: WriteHandle): void => {
      try {
        this.fs.closeHandle(entry.handle);
      } catch {
        // Ignore close errors during cleanup.
      }
    });
    upload.writes.clear();
    if (this.fs.exists(upload.stageDir)) {
      this.fs.removeRecursive(upload.stageDir);
    }
  }

  private begin(params: Record<string, unknown>): Record<string, unknown> {
    const directoryPath = optionalString(params, 'directory');
    if (directoryPath === null) {
      throw new OhosFileError('Session attachments belong to the executing machine');
    }
    const name = validateSingleName(requireString(params, 'name'));
    const kind = requireString(params, 'kind');
    if (kind !== 'file' && kind !== 'directory') {
      throw new OhosFileError('Invalid file kind');
    }
    const isDirectory = kind === 'directory';
    const conflict = requireString(params, 'conflict');
    if (conflict !== 'ask' && conflict !== 'skip' && conflict !== 'rename' && conflict !== 'replace') {
      throw new OhosFileError('Invalid conflict policy');
    }
    const directoryDiskPath = this.resolveVirtualPath(directoryPath, false);
    const dirStat = this.fs.lstat(directoryDiskPath);
    if (dirStat === null || dirStat.isSymbolicLink || !dirStat.isDirectory) {
      throw new OhosFileError('A destination folder is required');
    }
    const existingStat = this.fs.lstat(`${directoryDiskPath}/${name}`);
    if (existingStat !== null) {
      if (conflict === 'skip') {
        return { transferId: '', skipped: true };
      }
      if (conflict === 'ask') {
        throw conflictError();
      }
      if (conflict === 'replace' && (isDirectory || existingStat.isDirectory || existingStat.isSymbolicLink)) {
        throw conflictError('Replacing an existing folder is unsupported. Keep both instead.');
      }
    }
    const targetName = conflict === 'rename' ? this.unusedName(directoryDiskPath, name, isDirectory) : name;
    const transferId = this.fs.generateId();
    const stageDir = `${this.stagingDir}/${transferId}`;
    this.fs.mkdirp(stageDir);
    if (isDirectory) {
      this.fs.mkdirp(`${stageDir}/item`);
    }
    this.uploads.set(transferId, {
      directoryPath,
      directoryDiskPath,
      requestedName: name,
      name: targetName,
      isDirectory,
      conflict,
      stageDir,
      writes: new Map<string, WriteHandle>(),
      finished: new Set<string>(),
    });
    return { transferId, skipped: false };
  }

  private commit(params: Record<string, unknown>): Record<string, unknown> {
    const transferId = requireString(params, 'transferId');
    const upload = this.requireUpload(params);
    if (upload.writes.size > 0) {
      throw new OhosFileError('Transfer has unfinished files');
    }
    if (!upload.isDirectory && !upload.finished.has('')) {
      throw new OhosFileError('Transfer has no completed file');
    }
    if (upload.conflict === 'rename') {
      upload.name = this.unusedName(upload.directoryDiskPath, upload.requestedName, upload.isDirectory);
    }
    const destDiskPath = `${upload.directoryDiskPath}/${upload.name}`;
    const existingStat = this.fs.lstat(destDiskPath);
    const virtualDestPath = `${upload.directoryPath}/${upload.name}`;
    if (existingStat !== null && upload.conflict === 'skip') {
      this.removeUpload(transferId);
      return { path: virtualDestPath, skipped: true };
    }
    if (existingStat !== null) {
      if (upload.conflict !== 'replace' || upload.isDirectory || existingStat.isDirectory || existingStat.isSymbolicLink) {
        throw conflictError();
      }
      this.fs.unlink(destDiskPath);
    }
    this.fs.rename(`${upload.stageDir}/item`, destDiskPath);
    this.removeUpload(transferId);
    return { path: virtualDestPath };
  }

  callJson(method: string, paramsJson: string, encodedData: string | null): string {
    this.checkOpen();
    let params: Record<string, unknown> = {};
    if (paramsJson.length > 0) {
      const parsed: unknown = JSON.parse(paramsJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        params = parsed as Record<string, unknown>;
      }
    }
    const reply = this.dispatch(method, params, encodedData);
    if (reply.data !== null) {
      return JSON.stringify({ value: reply.value, data: reply.data });
    }
    return JSON.stringify({ value: reply.value });
  }

  private dispatch(
    method: string,
    params: Record<string, unknown>,
    encodedData: string | null,
  ): { value: unknown; data: string | null } {
    if (method === 'list') {
      const path = optionalString(params, 'path') ?? DOCUMENTS_VIRTUAL_ROOT;
      const strict = params.strict === true;
      return { value: this.list(path, strict), data: null };
    }
    if (method === 'stat') {
      const virtualPath = requireString(params, 'path');
      const diskPath = this.resolveVirtualPath(virtualPath, true);
      const stat = this.fs.lstat(diskPath);
      if (stat === null) {
        throw new OhosFileError('File no longer exists');
      }
      const lastSlash = virtualPath.lastIndexOf('/');
      const name = lastSlash >= 0 ? virtualPath.slice(lastSlash + 1) : virtualPath;
      return { value: this.statToEntry(virtualPath, name, stat), data: null };
    }
    if (method === 'resolve') {
      throw new OhosFileError('Agent resources belong to the executing machine');
    }
    if (method === 'openRead') {
      if (this.reads.size >= FILE_MAX_OPEN_READS) {
        throw new OhosFileError('Too many open file reads');
      }
      const session = this.openReadSession(params);
      const readId = this.fs.generateId();
      this.reads.set(readId, session);
      return { value: { readId }, data: null };
    }
    if (method === 'read') {
      return this.read(params);
    }
    if (method === 'closeRead') {
      const readId = requireString(params, 'readId');
      const session = this.reads.get(readId);
      if (session !== undefined) {
        this.reads.delete(readId);
        try {
          this.validateReadSession(session);
        } finally {
          this.fs.closeHandle(session.handle);
        }
      }
      return { value: null, data: null };
    }
    if (method === 'begin') {
      return { value: this.begin(params), data: null };
    }
    if (method === 'mkdir') {
      const upload = this.requireUpload(params);
      if (!upload.isDirectory) {
        throw new OhosFileError('A directory transfer is required');
      }
      const relative = requireString(params, 'path');
      const parts = splitRelativeSegments(relative);
      if (parts.length > 0) {
        this.fs.mkdirp(`${upload.stageDir}/item/${parts.join('/')}`);
      }
      return { value: null, data: null };
    }
    if (method === 'write') {
      const upload = this.requireUpload(params);
      const relative = requireString(params, 'path');
      const filePath = this.stageFilePath(upload, relative);
      const offset = requireSafeInt(params, 'offset');
      if (encodedData === null || encodedData.length > MAX_BASE64_CHUNK_CHARS || upload.finished.has(relative)) {
        throw new OhosFileError('Invalid file write');
      }
      const bytes = this.fs.decodeBase64(encodedData);
      if (bytes.byteLength > FILE_CHUNK_BYTES) {
        throw new OhosFileError('Invalid file write');
      }
      let writeEntry = upload.writes.get(relative);
      if (writeEntry === undefined) {
        if (offset !== 0) {
          throw new OhosFileError('File writes must start at zero');
        }
        const parentSlash = filePath.lastIndexOf('/');
        if (parentSlash > 0) {
          this.fs.mkdirp(filePath.slice(0, parentSlash));
        }
        writeEntry = { handle: this.fs.openWriteCreate(filePath), offset: 0 };
        upload.writes.set(relative, writeEntry);
      }
      if (writeEntry.offset !== offset) {
        throw new OhosFileError('File writes must be sequential');
      }
      if (bytes.byteLength > 0) {
        this.fs.writeChunk(writeEntry.handle, bytes);
        writeEntry.offset += bytes.byteLength;
      }
      return { value: { bytes: bytes.byteLength }, data: null };
    }
    if (method === 'finish') {
      const upload = this.requireUpload(params);
      const relative = requireString(params, 'path');
      const expectedSize = requireSafeInt(params, 'size');
      const writeEntry = upload.writes.get(relative);
      if (writeEntry === undefined) {
        throw new OhosFileError('Transfer has no open file');
      }
      if (writeEntry.offset !== expectedSize) {
        throw new OhosFileError('File size does not match the received bytes');
      }
      this.fs.closeHandle(writeEntry.handle);
      upload.writes.delete(relative);
      upload.finished.add(relative);
      return { value: null, data: null };
    }
    if (method === 'commit') {
      return { value: this.commit(params), data: null };
    }
    if (method === 'abort') {
      this.removeUpload(requireString(params, 'transferId'));
      return { value: null, data: null };
    }
    throw new OhosFileError('Unknown file operation');
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.reads.forEach((session: ReadSession): void => {
      try {
        this.fs.closeHandle(session.handle);
      } catch {
        // Ignore close errors during teardown.
      }
    });
    this.reads.clear();
    const uploadIds = Array.from(this.uploads.keys());
    for (let i = 0; i < uploadIds.length; i++) {
      this.removeUpload(uploadIds[i]);
    }
    if (this.fs.exists(this.stagingDir)) {
      try {
        this.fs.removeRecursive(this.stagingDir);
      } catch {
        // Ignore staging removal failure during teardown.
      }
    }
  }
}
