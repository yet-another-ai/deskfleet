import { common } from "@kit.AbilityKit";
import { fileIo as fs, fileUri, picker } from "@kit.CoreFileKit";
import { photoAccessHelper } from "@kit.MediaLibraryKit";
import {
  PickedDescriptor,
  PickerDriver,
  supportsFolderSelection,
} from "../core/NshRuntimeTypes";

export { PickedDescriptor, supportsFolderSelection };

const STAGED_CACHE_SUBDIR = "nsh-picked";
const STAGED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STAGED_CACHE_BYTES = 1024 * 1024 * 1024;
const COPY_CHUNK_BYTES = 64 * 1024;
const MAX_FILENAME_UTF8_BYTES = 180;

const activeBatchDirs: Set<string> = new Set();
let stageSequence = 0;

interface StagedBatchInfo {
  path: string;
  mtimeMs: number;
  bytes: number;
}

interface PinnedDialogItem {
  directPath?: string;
  file?: fs.File;
  name: string;
  index: number;
}

function decodeUriSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function stripRawFileUriQuery(uri: string): string {
  const query = uri.indexOf("?");
  const hash = uri.indexOf("#");
  let end = uri.length;
  if (query >= 0 && query < end) {
    end = query;
  }
  if (hash >= 0 && hash < end) {
    end = hash;
  }
  return uri.slice(0, end);
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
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

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    let charBytes = 3;
    let step = 1;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && end + 1 < text.length) {
      const next = text.charCodeAt(end + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      }
    }
    if (bytes + charBytes > maxBytes) {
      break;
    }
    bytes += charBytes;
    end += step;
  }
  return text.slice(0, end);
}

function sanitizeFilename(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\x00-\x1f\x7f/\\]/g, "_")
    .replace(/^\.+$/, "")
    .trim();
  if (cleaned.length === 0) {
    return fallback;
  }
  if (utf8ByteLength(cleaned) <= MAX_FILENAME_UTF8_BYTES) {
    return cleaned;
  }
  const dot = cleaned.lastIndexOf(".");
  if (dot > 0 && dot < cleaned.length - 1) {
    const ext = cleaned.slice(dot);
    const extBytes = utf8ByteLength(ext);
    if (extBytes < 48 && extBytes < MAX_FILENAME_UTF8_BYTES) {
      const stem = truncateUtf8Bytes(cleaned.slice(0, dot), MAX_FILENAME_UTF8_BYTES - extBytes);
      if (stem.length > 0) {
        return `${stem}${ext}`;
      }
    }
  }
  const truncated = truncateUtf8Bytes(cleaned, MAX_FILENAME_UTF8_BYTES);
  return truncated.length > 0 ? truncated : fallback;
}

function normalizePosixPath(raw: string): string {
  const parts = raw.replace(/\/+/g, "/").split("/");
  const stack: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.length === 0 || part === ".") {
      continue;
    }
    if (part === "..") {
      if (stack.length > 0) {
        stack.pop();
      }
      continue;
    }
    stack.push(part);
  }
  return `/${stack.join("/")}`;
}

function parseFileUriAuthority(uri: string): string | undefined {
  if (!uri.toLowerCase().startsWith("file://")) {
    return undefined;
  }
  const cleanUri = stripRawFileUriQuery(uri);
  const rest = cleanUri.slice(7);
  const slash = rest.indexOf("/");
  const host = slash >= 0 ? rest.slice(0, slash) : rest;
  return decodeUriSegment(host);
}

function uriToPosixPath(uri: string): string {
  if (uri.toLowerCase().startsWith("file://")) {
    const cleanUri = stripRawFileUriQuery(uri);
    try {
      return new fileUri.FileUri(cleanUri).path;
    } catch {
      const rest = cleanUri.slice(7);
      const slash = rest.indexOf("/");
      return slash >= 0 ? decodeUriSegment(rest.slice(slash)) : uri;
    }
  }
  return uri;
}

function basenameFromUri(uri: string, fallback: string): string {
  let raw = "";
  if (uri.toLowerCase().startsWith("file://")) {
    const cleanUri = stripRawFileUriQuery(uri);
    try {
      raw = new fileUri.FileUri(cleanUri).name;
    } catch {
      const slash = cleanUri.lastIndexOf("/");
      const seg = slash >= 0 ? cleanUri.slice(slash + 1) : cleanUri;
      raw = decodeUriSegment(seg);
    }
  } else {
    const slash = uri.lastIndexOf("/");
    raw = slash >= 0 ? uri.slice(slash + 1) : uri;
  }
  return sanitizeFilename(raw, fallback);
}

function parentFolderNameFromUri(uri: string): string | undefined {
  const path = uriToPosixPath(uri);
  const parts = path.split("/").filter((part: string): boolean => part.length > 0);
  if (parts.length < 2) {
    return undefined;
  }
  const raw = parts[parts.length - 2].trim();
  const sanitized = sanitizeFilename(raw, "");
  return sanitized.length > 0 ? sanitized : undefined;
}

function deriveFolderName(uris: string[]): string {
  let commonName: string | undefined = undefined;
  for (let i = 0; i < uris.length; i++) {
    const parent = parentFolderNameFromUri(uris[i]);
    if (parent === undefined) {
      return "picked-folder";
    }
    if (commonName === undefined) {
      commonName = parent;
    } else if (commonName !== parent) {
      return "picked-folder";
    }
  }
  return commonName ?? "picked-folder";
}

function disambiguateFilename(name: string, usedLower: Set<string>): string {
  if (!usedLower.has(name.toLowerCase())) {
    usedLower.add(name.toLowerCase());
    return name;
  }
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0 && dot < name.length - 1;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : "";
  for (let n = 2; ; n++) {
    const suffix = `-${n}${ext}`;
    const suffixBytes = utf8ByteLength(suffix);
    const stemBudget = Math.max(0, MAX_FILENAME_UTF8_BYTES - suffixBytes);
    const truncatedStem = truncateUtf8Bytes(stem, stemBudget);
    const candidate = truncatedStem.length > 0 ? `${truncatedStem}${suffix}` : `file-${n}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

function isOwnSandboxAuthority(
  context: common.UIAbilityContext,
  authority: string | undefined,
): boolean {
  if (authority === undefined || authority.length === 0 || authority.toLowerCase() === "localhost") {
    return true;
  }
  const bundleName = context.abilityInfo?.bundleName ?? "";
  return bundleName.length > 0 && authority === bundleName;
}

function isDirectPosixAuthority(
  context: common.UIAbilityContext,
  authority: string | undefined,
): boolean {
  if (isOwnSandboxAuthority(context, authority)) {
    return true;
  }
  return authority !== undefined && authority.toLowerCase() === "docs";
}

function isDirectlyReadablePosixPath(filePath: string): boolean {
  if (!filePath.startsWith("/")) {
    return false;
  }
  try {
    if (!fs.accessSync(filePath, fs.AccessModeType.READ)) {
      return false;
    }
    const stat = fs.statSync(filePath);
    return stat.isFile() || stat.isDirectory();
  } catch {
    return false;
  }
}

function resolveOwnSandboxPath(
  context: common.UIAbilityContext,
  uri: string,
): string | undefined {
  const authority = parseFileUriAuthority(uri);
  if (!isOwnSandboxAuthority(context, authority)) {
    return undefined;
  }
  const candidate = uriToPosixPath(uri);
  if (!candidate.startsWith("/")) {
    return undefined;
  }
  const normalized = normalizePosixPath(candidate);
  const roots: string[] = [context.filesDir, context.cacheDir].filter(
    (dir: string | undefined): boolean => typeof dir === "string" && dir.length > 0,
  );
  for (let i = 0; i < roots.length; i++) {
    const root = normalizePosixPath(roots[i]);
    if (normalized === root || normalized.startsWith(`${root}/`)) {
      return isDirectlyReadablePosixPath(normalized) ? normalized : undefined;
    }
  }
  return undefined;
}

function computeTreeBytes(targetPath: string, depth: number = 0): number {
  if (depth > 8) {
    return 0;
  }
  try {
    const st = fs.statSync(targetPath);
    if (!st.isDirectory()) {
      return st.size;
    }
    let total = 0;
    const entries = fs.listFileSync(targetPath);
    for (let i = 0; i < entries.length; i++) {
      total += computeTreeBytes(`${targetPath}/${entries[i]}`, depth + 1);
    }
    return total;
  } catch {
    return 0;
  }
}

function removePathRecursive(targetPath: string): void {
  try {
    fs.rmdirSync(targetPath);
  } catch {
    try {
      fs.unlinkSync(targetPath);
    } catch {}
  }
}

function pruneStagedCache(rootDir: string): void {
  try {
    if (!fs.accessSync(rootDir)) {
      return;
    }
    const now = Date.now();
    const entries = fs.listFileSync(rootDir);
    const live: StagedBatchInfo[] = [];
    let totalBytes = 0;
    for (let i = 0; i < entries.length; i++) {
      const entryPath = `${rootDir}/${entries[i]}`;
      if (activeBatchDirs.has(entryPath)) {
        continue;
      }
      try {
        const st = fs.statSync(entryPath);
        const mtimeMs = st.mtime * 1000;
        if (now - mtimeMs > STAGED_CACHE_TTL_MS) {
          removePathRecursive(entryPath);
          continue;
        }
        const entryBytes = st.isDirectory() ? computeTreeBytes(entryPath) : st.size;
        totalBytes += entryBytes;
        live.push({ path: entryPath, mtimeMs, bytes: entryBytes });
      } catch {}
    }
    if (totalBytes > MAX_STAGED_CACHE_BYTES) {
      live.sort((a: StagedBatchInfo, b: StagedBatchInfo): number => a.mtimeMs - b.mtimeMs);
      for (let i = 0; i < live.length && totalBytes > MAX_STAGED_CACHE_BYTES; i++) {
        removePathRecursive(live[i].path);
        totalBytes -= live[i].bytes;
      }
    }
  } catch {}
}

function closePinnedItems(items: PinnedDialogItem[]): void {
  for (let i = 0; i < items.length; i++) {
    const file = items[i].file;
    if (file !== undefined) {
      items[i].file = undefined;
      try {
        fs.closeSync(file);
      } catch {}
    }
  }
}

async function copyFdToFile(srcFd: number, destPath: string): Promise<void> {
  let destFile: fs.File | undefined = undefined;
  let ok = false;
  try {
    destFile = fs.openSync(
      destPath,
      fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC,
    );
    const buffer = new ArrayBuffer(COPY_CHUNK_BYTES);
    while (true) {
      const read = await fs.read(srcFd, buffer);
      if (read <= 0) {
        break;
      }
      let consumed = 0;
      while (consumed < read) {
        const remaining = read - consumed;
        const chunk: ArrayBuffer = consumed === 0 ? buffer : buffer.slice(consumed, read);
        const wrote = await fs.write(destFile.fd, chunk, { length: remaining });
        if (wrote <= 0 || wrote > remaining) {
          throw new Error(`short write copying picked file (${wrote}/${remaining})`);
        }
        consumed += wrote;
      }
    }
    const fdToClose = destFile.fd;
    destFile = undefined;
    fs.closeSync(fdToClose);
    ok = true;
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    if (destFile !== undefined) {
      try {
        fs.closeSync(destFile.fd);
      } catch {}
    }
    if (!ok) {
      try {
        fs.unlinkSync(destPath);
      } catch {}
    }
  }
}

async function stagePickedFolder(
  context: common.UIAbilityContext,
  uris: string[],
): Promise<string[]> {
  const pinned: PinnedDialogItem[] = [];
  const pinnedUris: string[] = [];
  let batchDir: string | undefined = undefined;
  let committed = false;
  try {
    // Pin HarmonyOS's temporary URI read grants synchronously before any async copy work.
    for (let i = 0; i < uris.length; i++) {
      const uri = uris[i];
      const name = basenameFromUri(uri, `file_${i}`);
      const file = fs.openSync(uri, fs.OpenMode.READ_ONLY);
      let isDir = false;
      try {
        isDir = fs.statSync(file.fd).isDirectory();
      } catch {}
      if (isDir) {
        try {
          fs.closeSync(file);
        } catch {}
        throw new Error(`picked entry is not a regular file: ${name}`);
      }
      pinned.push({ file, name, index: i });
      pinnedUris.push(uri);
    }
    if (pinned.length === 0) {
      return [];
    }

    const cacheRoot = `${context.cacheDir}/${STAGED_CACHE_SUBDIR}`;
    batchDir = `${cacheRoot}/batch-${Date.now()}-${++stageSequence}`;
    activeBatchDirs.add(batchDir);
    pruneStagedCache(cacheRoot);
    const folderName = deriveFolderName(pinnedUris);
    const stagedFolderDir = `${batchDir}/${folderName}`;
    fs.mkdirSync(stagedFolderDir, true);
    const usedNames: Set<string> = new Set();
    for (let i = 0; i < pinned.length; i++) {
      const item = pinned[i];
      const srcFile = item.file;
      if (srcFile === undefined) {
        continue;
      }
      const uniqueName = disambiguateFilename(item.name, usedNames);
      const destPath = `${stagedFolderDir}/${uniqueName}`;
      await copyFdToFile(srcFile.fd, destPath);
      item.file = undefined;
      try {
        fs.closeSync(srcFile);
      } catch {}
    }
    committed = true;
    return [stagedFolderDir];
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    closePinnedItems(pinned);
    if (!committed && batchDir !== undefined) {
      removePathRecursive(batchDir);
    }
    if (batchDir !== undefined) {
      activeBatchDirs.delete(batchDir);
    }
  }
}

async function resolveOrStagePickedItems(
  context: common.UIAbilityContext,
  uris: string[],
  allowDirectExternalPosix: boolean,
): Promise<string[]> {
  const items: PinnedDialogItem[] = [];
  let needsStaging = false;
  let batchDir: string | undefined = undefined;
  let committed = false;

  try {
    // Resolve directly readable paths or pin temporary URI read grants synchronously.
    for (let i = 0; i < uris.length; i++) {
      const uri = uris[i];
      const ownSandbox = resolveOwnSandboxPath(context, uri);
      if (ownSandbox !== undefined) {
        items.push({ directPath: ownSandbox, name: "", index: i });
        continue;
      }
      const decodedPath = uriToPosixPath(uri);
      if (allowDirectExternalPosix) {
        const authority = parseFileUriAuthority(uri);
        if (isDirectPosixAuthority(context, authority) && isDirectlyReadablePosixPath(decodedPath)) {
          items.push({ directPath: decodedPath, name: "", index: i });
          continue;
        }
      }
      const name = basenameFromUri(uri, `file_${i}`);
      const file = fs.openSync(uri, fs.OpenMode.READ_ONLY);
      let isDir = false;
      try {
        isDir = fs.statSync(file.fd).isDirectory();
      } catch {}
      if (isDir) {
        try {
          fs.closeSync(file);
        } catch {}
        throw new Error(`picked directory is not directly readable: ${name}`);
      }
      items.push({ file, name, index: i });
      needsStaging = true;
    }

    if (needsStaging) {
      const cacheRoot = `${context.cacheDir}/${STAGED_CACHE_SUBDIR}`;
      batchDir = `${cacheRoot}/batch-${Date.now()}-${++stageSequence}`;
      activeBatchDirs.add(batchDir);
      pruneStagedCache(cacheRoot);
      fs.mkdirSync(batchDir, true);
    }
    const results: string[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.directPath !== undefined) {
        results.push(item.directPath);
        continue;
      }
      const srcFile = item.file;
      if (srcFile === undefined || batchDir === undefined) {
        continue;
      }
      const itemDir = `${batchDir}/${item.index}`;
      const destPath = `${itemDir}/${item.name}`;
      fs.mkdirSync(itemDir, true);
      await copyFdToFile(srcFile.fd, destPath);
      item.file = undefined;
      try {
        fs.closeSync(srcFile);
      } catch {}
      results.push(destPath);
    }
    committed = true;
    return results;
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    closePinnedItems(items);
    if (!committed && batchDir !== undefined) {
      removePathRecursive(batchDir);
    }
    if (batchDir !== undefined) {
      activeBatchDirs.delete(batchDir);
    }
  }
}

function deliverPickedUris(
  uris: Array<string>,
  limit: number,
  prefix: string,
  isClosed: () => boolean,
  deliver: (files: PickedDescriptor[]) => void,
): void {
  if (isClosed()) {
    return;
  }
  const handles: fs.File[] = [];
  const files: PickedDescriptor[] = [];
  try {
    for (let i = 0; i < uris.length && i < limit; i++) {
      try {
        const file = fs.openSync(uris[i], fs.OpenMode.READ_ONLY);
        handles.push(file);
        const rawName = uris[i].split("/").pop() ?? `${prefix}_${i}`;
        let name = rawName;
        try {
          name = decodeURIComponent(rawName);
        } catch {}
        files.push({ fd: file.fd, name });
      } catch (error) {
        console.warn(`NSH picked ${prefix}: ${String(error)}`);
      }
    }
    // Rust retains independent descriptors synchronously; bytes are read on its worker.
    if (!isClosed()) {
      deliver(files);
    }
  } finally {
    for (const file of handles) {
      try {
        fs.closeSync(file);
      } catch {}
    }
  }
}

export function pickImages(
  limit: number,
  isClosed: () => boolean,
  deliver: (files: PickedDescriptor[]) => void,
): void {
  try {
    const photoPicker = new photoAccessHelper.PhotoViewPicker();
    const options = new photoAccessHelper.PhotoSelectOptions();
    options.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
    options.maxSelectNumber = limit;
    photoPicker
      .select(options)
      .then((result: photoAccessHelper.PhotoSelectResult): void => {
        if (!isClosed()) {
          deliverPickedUris(result?.photoUris ?? [], limit, "image", isClosed, deliver);
        }
      })
      .catch((): void => {
        if (!isClosed()) {
          deliver([]);
        }
      });
  } catch {
    if (!isClosed()) {
      deliver([]);
    }
  }
}

export function pickFiles(
  context: common.UIAbilityContext,
  limit: number,
  filters: string[] | undefined,
  isClosed: () => boolean,
  deliver: (files: PickedDescriptor[]) => void,
): void {
  try {
    const documentPicker = new picker.DocumentViewPicker(context);
    const options = new picker.DocumentSelectOptions();
    options.maxSelectNumber = limit;
    if (filters && filters.length > 0) {
      options.fileSuffixFilters = filters;
    }
    documentPicker
      .select(options)
      .then((uris: Array<string>): void => {
        if (!isClosed()) {
          deliverPickedUris(uris ?? [], limit, "file", isClosed, deliver);
        }
      })
      .catch((): void => {
        if (!isClosed()) {
          deliver([]);
        }
      });
  } catch {
    if (!isClosed()) {
      deliver([]);
    }
  }
}

export async function openFileDialog(
  context: common.UIAbilityContext,
  count?: number,
  mode?: string,
  filters?: string[],
  defaultUri?: string,
): Promise<string[]> {
  const folderSelectionSupported = supportsFolderSelection();
  const documentPicker = new picker.DocumentViewPicker(context);
  const options = new picker.DocumentSelectOptions();
  if (folderSelectionSupported) {
    options.maxSelectNumber = Math.max(1, Math.min(500, count ?? 1));
    if (mode === "folders") {
      options.selectMode = picker.DocumentSelectMode.FOLDER;
    } else {
      options.selectMode = picker.DocumentSelectMode.FILE;
    }
  } else {
    options.selectMode = picker.DocumentSelectMode.FILE;
    if (mode === "folders") {
      options.maxSelectNumber = 500;
    } else {
      options.maxSelectNumber = Math.max(1, Math.min(500, count ?? 1));
    }
  }
  if (filters && filters.length > 0 && mode !== "folders") {
    options.fileSuffixFilters = filters;
  }
  if (defaultUri && defaultUri.length > 0) {
    options.defaultFilePathUri = defaultUri.includes("://")
      ? defaultUri
      : fileUri.getUriFromPath(defaultUri);
  }
  const uris = (await documentPicker.select(options)) ?? [];
  if (uris.length === 0) {
    return [];
  }
  if (!folderSelectionSupported && mode === "folders") {
    return stagePickedFolder(context, uris);
  }
  return resolveOrStagePickedItems(context, uris, folderSelectionSupported);
}

export async function saveFileDialog(
  context: common.UIAbilityContext,
  name?: string,
  filters?: string[],
  defaultUri?: string,
): Promise<string[]> {
  const documentPicker = new picker.DocumentViewPicker(context);
  const options = new picker.DocumentSaveOptions();
  if (name && name.length > 0) {
    options.newFileNames = [name];
  }
  if (filters && filters.length > 0) {
    options.fileSuffixChoices = filters;
  }
  if (defaultUri && defaultUri.length > 0) {
    options.defaultFilePathUri = defaultUri.includes("://")
      ? defaultUri
      : fileUri.getUriFromPath(defaultUri);
  }
  const uris = (await documentPicker.save(options)) ?? [];
  return uris.map((uri: string): string => {
    try {
      return uri.startsWith("file://") ? new fileUri.FileUri(uri).path : uri;
    } catch {
      return uri;
    }
  });
}

export class NativePicker implements PickerDriver {
  pickImages(
    limit: number,
    isClosed: () => boolean,
    deliver: (files: PickedDescriptor[]) => void,
  ): void {
    pickImages(limit, isClosed, deliver);
  }

  pickFiles(
    context: common.UIAbilityContext,
    limit: number,
    filters: string[] | undefined,
    isClosed: () => boolean,
    deliver: (files: PickedDescriptor[]) => void,
  ): void {
    pickFiles(context, limit, filters, isClosed, deliver);
  }

  async openFileDialog(
    context: common.UIAbilityContext,
    count?: number,
    mode?: string,
    filters?: string[],
    defaultUri?: string,
  ): Promise<string[]> {
    return openFileDialog(context, count, mode, filters, defaultUri);
  }

  async saveFileDialog(
    context: common.UIAbilityContext,
    name?: string,
    filters?: string[],
    defaultUri?: string,
  ): Promise<string[]> {
    return saveFileDialog(context, name, filters, defaultUri);
  }
}
