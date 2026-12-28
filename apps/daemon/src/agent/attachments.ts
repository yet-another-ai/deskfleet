import { createHmac, randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { copyFile, link, lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises"
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable"

const DRAFT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const STALE_DRAFT_MS = 24 * 60 * 60 * 1000
const DRAFT_SWEEP_INTERVAL_MS = 10 * 60 * 1000

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
  "image/vnd.microsoft.icon": ".ico",
}

const INLINE_IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
}
const INLINE_IMAGE_MIMES = new Set(Object.values(INLINE_IMAGE_EXTENSIONS))
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_INLINE_PROMPT_IMAGE_BYTES = 16 * 1024 * 1024

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function inlineImageMime(block: Extract<ContentBlock, { type: "resource_link" }>, path: string): string | undefined {
  const explicit = block.mimeType?.split(";")[0]?.trim().toLowerCase()
  if (explicit) return INLINE_IMAGE_MIMES.has(explicit) ? explicit : undefined
  return INLINE_IMAGE_EXTENSIONS[extname(path).toLowerCase()]
}

function safeFileName(raw: string, fallback: string): string {
  const cleaned = basename(raw.replaceAll("\\", "/")).replace(/[\0-\x1f<>:"/\\|?*]+/gu, "_").trim()
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback
  return cleaned.slice(0, 200)
}

function resourceFileName(uri: string): string {
  const pathPart = uri.split(/[?#]/u, 1)[0] ?? ""
  let decoded = pathPart
  try { decoded = decodeURIComponent(pathPart) } catch { /* keep raw */ }
  const candidate = safeFileName(decoded, "pasted-text.txt")
  return extname(candidate) ? candidate : `${candidate}.txt`
}

/** Daemon-managed Session attachment storage outside optional Git worktrees. */
export class SessionAttachments {
  readonly #selectionSecret = randomBytes(32)
  readonly #directory: string
  readonly #draftsDirectory: string
  readonly #superAgentDirectory: string
  readonly #legacyDirectory: string | undefined
  #lastSweepAt = 0

  constructor(directory: string, legacyDirectory?: string) {
    this.#directory = resolve(directory, "session-attachments")
    this.#draftsDirectory = join(this.#directory, ".drafts")
    this.#superAgentDirectory = resolve(legacyDirectory ?? directory, "super-agent-attachments")
    const legacy = legacyDirectory ? resolve(legacyDirectory, "session-attachments") : undefined
    this.#legacyDirectory = legacy && legacy !== this.#directory ? legacy : undefined
  }

  #sessionPath(sessionId: string): string {
    if (!/^[1-9][0-9]*$/u.test(sessionId)) throw new Error("Invalid workspace session ID")
    return join(this.#directory, sessionId)
  }

  #draftPath(draftId: string): string {
    if (!DRAFT_ID.test(draftId)) throw new Error("Invalid draft attachment ID")
    return join(this.#draftsDirectory, draftId.toLowerCase())
  }

  async #sweepExpiredDrafts(): Promise<void> {
    const now = Date.now()
    if (now - this.#lastSweepAt < DRAFT_SWEEP_INTERVAL_MS) return
    this.#lastSweepAt = now
    const entries = await readdir(this.#draftsDirectory, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || !DRAFT_ID.test(entry.name)) continue
      const candidate = join(this.#draftsDirectory, entry.name)
      const info = await lstat(candidate).catch(() => undefined)
      if (info && now - info.mtimeMs > STALE_DRAFT_MS) {
        await rm(candidate, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  /** A files-channel listing or completed upload authorizes only this path for this registered user. */
  fileGrant(userId: string, path: string): string {
    return createHmac("sha256", this.#selectionSecret).update(JSON.stringify([userId, path])).digest("hex")
  }

  async directory(sessionId: string): Promise<string> {
    const target = this.#sessionPath(sessionId)
    await mkdir(target, { recursive: true, mode: 0o700 })
    return realpath(target)
  }

  async draftDirectory(draftId: string): Promise<string> {
    await this.#sweepExpiredDrafts()
    const target = this.#draftPath(draftId)
    await mkdir(target, { recursive: true, mode: 0o700 })
    return realpath(target)
  }

  async #createUnique(sessionId: string, requestedName: string, writeAt: (destPath: string) => Promise<void>): Promise<{ path: string; uri: string; name: string }> {
    const dir = await this.directory(sessionId)
    const clean = safeFileName(requestedName, "attachment")
    const extension = extname(clean)
    const stem = extension ? clean.slice(0, -extension.length) : clean
    for (let index = 0; ; index++) {
      const name = index ? `${stem} (${index})${extension}` : clean
      const path = join(dir, name)
      try {
        await writeAt(path)
        return { path, uri: pathToFileURL(path).href, name }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue
        throw error
      }
    }
  }

  #draftRelativeParts(root: string, candidate: string): [string, string] | undefined {
    const rel = relative(root, candidate)
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
    const parts = rel.split(sep)
    if (parts.length !== 2 || !DRAFT_ID.test(parts[0]!) || !parts[1]) return undefined
    return [parts[0]!, parts[1]!]
  }

  /** Link or copy pre-uploaded draft files into the Session's attachment directory before recording input. */
  async adoptDrafts(sessionId: string, content: ContentBlock[]): Promise<ContentBlock[]> {
    await this.#sweepExpiredDrafts()
    const draftsRoot = await realpath(this.#draftsDirectory).catch(() => undefined)
    const sessionRoot = draftsRoot ? undefined : await realpath(this.#directory).catch(() => undefined)
    const expectedDraftsRoot = draftsRoot ?? (sessionRoot ? join(sessionRoot, ".drafts") : this.#draftsDirectory)
    const adopted: ContentBlock[] = []
    for (const block of content) {
      if (block.type !== "resource_link" || !/^file:/iu.test(block.uri)) { adopted.push(block); continue }
      const rawPath = (() => { try { return fileURLToPath(block.uri, { windows: process.platform === "win32" }) } catch { return undefined } })()
      const requestedDraft = rawPath
        ? (this.#draftRelativeParts(expectedDraftsRoot, rawPath) ?? this.#draftRelativeParts(this.#draftsDirectory, rawPath))
        : undefined
      const canonical = rawPath && draftsRoot ? await realpath(rawPath).catch(() => undefined) : undefined
      const parts = canonical && draftsRoot ? this.#draftRelativeParts(draftsRoot, canonical) : undefined
      const info = canonical && parts ? await lstat(canonical).catch(() => undefined) : undefined
      if (!canonical || !parts || !info?.isFile()) {
        if (requestedDraft) {
          throw new Error(`Draft attachment is no longer available: ${block.name || requestedDraft[1]}`)
        }
        adopted.push(block)
        continue
      }
      // Retain the staged .drafts entry until #sweepExpiredDrafts() expires it so concurrent
      // optimistic previews and retried submissions do not race with an immediate unlink.
      const saved = await this.#createUnique(sessionId, block.name || parts[1], async destPath => {
        try { await link(canonical, destPath) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error
          await copyFile(canonical, destPath, constants.COPYFILE_EXCL)
        }
      })
      adopted.push({ ...block, uri: saved.uri, name: saved.name, size: info.size })
    }
    return adopted
  }

  async write(sessionId: string, requestedName: string, data: Uint8Array): Promise<{ path: string; uri: string; name: string; size: number }> {
    const saved = await this.#createUnique(sessionId, requestedName, async path => {
      const handle = await open(path, "wx", 0o600)
      try {
        for (let offset = 0; offset < data.byteLength;) {
          const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset, offset)
          if (!bytesWritten) throw new Error("Could not write attachment data")
          offset += bytesWritten
        }
      } finally {
        await handle.close()
      }
    })
    return { ...saved, size: data.byteLength }
  }

  /** Adapt prompt attachments to provider capabilities before delivery without mutating the journal. */
  async preparePrompt(
    sessionId: string,
    content: ContentBlock[],
    capabilities?: { image?: boolean; embeddedContext?: boolean },
  ): Promise<ContentBlock[]> {
    const prepared: ContentBlock[] = []
    let remainingImageBytes = MAX_INLINE_PROMPT_IMAGE_BYTES
    let allowedRoots: readonly string[] | undefined
    const inlineRoots = async (): Promise<readonly string[]> => {
      if (allowedRoots) return allowedRoots
      const candidates = [
        this.#sessionPath(sessionId),
        ...(this.#legacyDirectory ? [join(this.#legacyDirectory, sessionId)] : []),
        this.#superAgentDirectory,
      ]
      const resolved = await Promise.all(candidates.map(dir => realpath(dir).catch(() => undefined)))
      allowedRoots = resolved.filter((dir): dir is string => Boolean(dir))
      return allowedRoots
    }
    for (const block of content) {
      if (block.type === "image" && !capabilities?.image) {
        const extension = IMAGE_EXTENSIONS[block.mimeType.toLowerCase()] ?? ".bin"
        const saved = await this.write(sessionId, `image${extension}`, Buffer.from(block.data, "base64"))
        prepared.push({ type: "resource_link", uri: saved.uri, name: saved.name, mimeType: block.mimeType, size: saved.size })
        continue
      }
      if (block.type === "resource_link" && capabilities?.image && /^file:/iu.test(block.uri)) {
        const inlined = await this.#inlineImageAttachment(block, inlineRoots, remainingImageBytes)
        if (inlined) {
          remainingImageBytes -= inlined.size
          prepared.push(inlined.block)
          continue
        }
      }
      if (block.type === "resource" && "text" in block.resource && !capabilities?.embeddedContext) {
        const saved = await this.write(sessionId, resourceFileName(block.resource.uri), Buffer.from(block.resource.text, "utf8"))
        prepared.push({
          type: "resource_link",
          uri: saved.uri,
          name: saved.name,
          mimeType: block.resource.mimeType ?? "text/plain",
          size: saved.size,
        })
        continue
      }
      prepared.push(block)
    }
    return prepared
  }

  async #inlineImageAttachment(
    block: Extract<ContentBlock, { type: "resource_link" }>,
    getRoots: () => Promise<readonly string[]>,
    remainingImageBytes: number,
  ): Promise<{ block: Extract<ContentBlock, { type: "image" }>; size: number } | undefined> {
    const rawPath = (() => { try { return fileURLToPath(block.uri, { windows: process.platform === "win32" }) } catch { return undefined } })()
    if (!rawPath) return undefined
    const mimeType = inlineImageMime(block, rawPath)
    if (!mimeType) return undefined
    const canonical = await realpath(rawPath).catch(() => undefined)
    if (!canonical) return undefined
    const roots = await getRoots()
    if (!roots.some(root => isWithin(root, canonical))) return undefined
    const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => undefined)
    if (!handle) return undefined
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size <= 0 || info.size > Math.min(MAX_INLINE_IMAGE_BYTES, remainingImageBytes)) return undefined
      const bytes = Buffer.alloc(info.size)
      for (let offset = 0; offset < info.size;) {
        const { bytesRead } = await handle.read(bytes, offset, info.size - offset, offset)
        if (!bytesRead) return undefined
        offset += bytesRead
      }
      return { block: { type: "image", mimeType, data: bytes.toString("base64") }, size: info.size }
    } catch {
      return undefined
    } finally {
      await handle.close()
    }
  }

  async destroy(sessionId: string): Promise<void> {
    await rm(this.#sessionPath(sessionId), { recursive: true, force: true })
    if (this.#legacyDirectory) await rm(join(this.#legacyDirectory, sessionId), { recursive: true, force: true })
  }
}
