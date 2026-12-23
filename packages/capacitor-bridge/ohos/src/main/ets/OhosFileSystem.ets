import { util } from '@kit.ArkTS';
import { uniformTypeDescriptor } from '@kit.ArkData';
import { fileIo, fileUri } from '@kit.CoreFileKit';
import { OhosFilesFs } from './LocalFilesEndpoint';
import { ShareFsStat, ShareInboxFs, UtdMetadata } from './ShareInbox';

/** HarmonyOS CoreFileKit / ArkData / ArkTS adapter backing ShareInbox and OhosLocalFilesEndpoint. */
export class OhosFileSystem implements ShareInboxFs, OhosFilesFs {
  private readonly base64: util.Base64Helper = new util.Base64Helper();

  lstat(path: string): ShareFsStat | null {
    try {
      const st = fileIo.lstatSync(path);
      return {
        isFile: st.isFile(),
        isDirectory: st.isDirectory(),
        isSymbolicLink: st.isSymbolicLink(),
        size: Number(st.size),
        mtimeMs: st.mtime * 1000,
        identity: String(st.ino),
      };
    } catch {
      return null;
    }
  }

  exists(path: string): boolean {
    try {
      return fileIo.accessSync(path);
    } catch {
      return false;
    }
  }

  mkdirp(path: string): void {
    const parts = path.split('/');
    let current = '';
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.length === 0) {
        continue;
      }
      current = `${current}/${part}`;
      if (!this.exists(current)) {
        fileIo.mkdirSync(current);
      }
    }
  }

  listDir(path: string): Array<string> {
    return fileIo.listFileSync(path);
  }

  openRead(path: string): number {
    const file = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
    return file.fd;
  }

  readChunk(handle: number, offset: number, length: number): Uint8Array {
    if (length <= 0) {
      return new Uint8Array(0);
    }
    const buffer = new ArrayBuffer(length);
    const options: fileIo.ReadOptions = { offset, length };
    const readBytes = fileIo.readSync(handle, buffer, options);
    if (readBytes <= 0) {
      return new Uint8Array(0);
    }
    return new Uint8Array(buffer, 0, readBytes);
  }

  closeHandle(handle: number): void {
    fileIo.closeSync(handle);
  }

  openWriteCreate(path: string): number {
    const file = fileIo.openSync(
      path,
      fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC,
    );
    return file.fd;
  }

  writeChunk(handle: number, data: Uint8Array): void {
    if (data.byteLength === 0) {
      return;
    }
    const slice = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const options: fileIo.WriteOptions = { length: data.byteLength };
    fileIo.writeSync(handle, slice, options);
  }

  rename(from: string, to: string): void {
    fileIo.renameSync(from, to);
  }

  unlink(path: string): void {
    fileIo.unlinkSync(path);
  }

  removeRecursive(path: string): void {
    const st = this.lstat(path);
    if (st === null) {
      return;
    }
    if (st.isSymbolicLink || !st.isDirectory) {
      fileIo.unlinkSync(path);
      return;
    }
    const children = fileIo.listFileSync(path);
    for (let i = 0; i < children.length; i++) {
      this.removeRecursive(`${path}/${children[i]}`);
    }
    fileIo.rmdirSync(path);
  }

  async copyUriToPath(uri: string, destPath: string): Promise<void> {
    let srcFile: fileIo.File | null = null;
    let destFile: fileIo.File | null = null;
    try {
      srcFile = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
      const srcStat = fileIo.statSync(srcFile.fd);
      if (!srcStat.isFile()) {
        throw new Error('A regular file is required');
      }
      destFile = fileIo.openSync(
        destPath,
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC,
      );
      await fileIo.copyFile(srcFile.fd, destFile.fd, 0);
    } finally {
      if (destFile !== null) {
        try {
          fileIo.closeSync(destFile);
        } catch {
          // Ignore close error.
        }
      }
      if (srcFile !== null) {
        try {
          fileIo.closeSync(srcFile);
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  extractUriName(uri: string): string {
    try {
      const parsed = new fileUri.FileUri(uri);
      return parsed.name ?? '';
    } catch {
      return '';
    }
  }

  resolveUtdMetadata(utd: string): UtdMetadata {
    try {
      const desc = uniformTypeDescriptor.getTypeDescriptor(utd);
      if (!desc) {
        return { mimeType: null, extension: null };
      }
      const mimeType = desc.mimeTypes && desc.mimeTypes.length > 0 ? desc.mimeTypes[0] : null;
      const extension = desc.filenameExtensions && desc.filenameExtensions.length > 0 ? desc.filenameExtensions[0] : null;
      return { mimeType, extension };
    } catch {
      return { mimeType: null, extension: null };
    }
  }

  encodeBase64(bytes: Uint8Array): string {
    if (bytes.byteLength === 0) {
      return '';
    }
    return this.base64.encodeToStringSync(bytes);
  }

  decodeBase64(data: string): Uint8Array {
    if (data.length === 0) {
      return new Uint8Array(0);
    }
    return this.base64.decodeSync(data, util.Type.BASIC);
  }

  generateId(): string {
    return util.generateRandomUUID(true);
  }
}

export const ohosFileSystem: OhosFileSystem = new OhosFileSystem();
