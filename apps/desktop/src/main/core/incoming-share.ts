import { randomUUID } from "node:crypto"
import { copyFile, mkdir, open, readFile, rm, stat } from "node:fs/promises"
import { basename, isAbsolute, join } from "node:path"
import type { IncomingShare, IncomingShareFileChunk } from "@deskfleet/client/incoming-share"
import { provide, type Container } from "injeca"
import { incomingShareEvents } from "../../shared/ipc-events.ts"
import { handleApi } from "./ipc.ts"
import { incomingShareCoreKey, mainIpcCoreKey } from "./keys.ts"

interface ManifestFile {
  id?: unknown
  name?: unknown
  path?: unknown
  mimeType?: unknown
}

interface ManifestPayload {
  files?: unknown
}

const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_SHARED_FILES = 50
const MAX_CHUNK_BYTES = 256 * 1024

function text(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 32768 || value.includes("\0")) {
    throw new Error("Invalid incoming share identifier")
  }
  return value
}

function sanitizeName(value: string): string {
  const trimmed = value.trim().replace(/[\0-\x1f\x7f/\\:]+/gu, "_")
  let base = basename(trimmed)
  if (!base || base === "." || base === "..") base = "File"
  while (new TextEncoder().encode(base).byteLength > 180) base = Array.from(base).slice(0, -1).join("")
  if (!base || base === "." || base === "..") return "File"
  return base
}

function unusedName(name: string, used: Set<string>): string {
  if (!used.has(name)) { used.add(name); return name }
  const dot = name.lastIndexOf(".")
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ""
  for (let index = 1; ; index++) {
    const candidate = `${stem} (${index})${extension}`
    if (!used.has(candidate)) { used.add(candidate); return candidate }
  }
}

interface ActiveFile {
  path: string
  size: number
}

/**
 * Owns macOS Share Extension handoff files in the main process. The renderer
 * receives metadata and bounded chunks; paths and filesystem access stay here.
 */
export class IncomingShareController {
  readonly #directory: string
  readonly #onChange?: () => void
  readonly #pending: IncomingShare[] = []
  readonly #active = new Map<string, Map<string, ActiveFile>>()
  #closed = false

  constructor(userData: string, onChange?: () => void) {
    this.#directory = join(userData, "incoming-shares")
    this.#onChange = onChange
  }

  async importManifest(manifestPath: string): Promise<void> {
    if (this.#closed) throw new Error("Incoming shares are closed")
    if (!isAbsolute(manifestPath) || manifestPath.includes("\0")) throw new Error("Invalid incoming share manifest")
    const raw = await readFile(manifestPath)
    if (raw.byteLength > MAX_MANIFEST_BYTES) throw new Error("Incoming share manifest is too large")
    const manifest = JSON.parse(raw.toString("utf8")) as ManifestPayload
    if (!Array.isArray(manifest.files) || manifest.files.length === 0 || manifest.files.length > MAX_SHARED_FILES) {
      throw new Error("Incoming share manifest has no supported files")
    }
    const shareId = randomUUID()
    const directory = join(this.#directory, shareId)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const files: IncomingShare["files"] = []
      const active = new Map<string, ActiveFile>()
      const used = new Set<string>()
      for (const [index, entry] of manifest.files.entries()) {
        if (!entry || typeof entry !== "object") throw new Error("Invalid incoming share file")
        const rawFile = entry as ManifestFile
        if (typeof rawFile.path !== "string" || !isAbsolute(rawFile.path) || rawFile.path.includes("\0")) {
          throw new Error("Invalid incoming share source path")
        }
        const source = await stat(rawFile.path).catch(() => undefined)
        if (!source?.isFile()) throw new Error("Shared file is unavailable")
        const name = unusedName(sanitizeName(typeof rawFile.name === "string" ? rawFile.name : basename(rawFile.path)), used)
        const destination = join(directory, name)
        await copyFile(rawFile.path, destination)
        const fileId = typeof rawFile.id === "string" && rawFile.id && rawFile.id.length <= 128 && !rawFile.id.includes("\0")
          ? `${index}-${rawFile.id}`
          : `${index}-${randomUUID()}`
        const mimeType = typeof rawFile.mimeType === "string" && rawFile.mimeType ? rawFile.mimeType : undefined
        files.push({ id: fileId, name, size: source.size, ...(mimeType ? { mimeType } : {}), path: destination })
        active.set(fileId, { path: destination, size: source.size })
      }
      this.#active.set(shareId, active)
      this.#pending.push({ id: shareId, createdAt: new Date().toISOString(), files })
      this.#onChange?.()
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  takePending(): IncomingShare | undefined {
    return this.#pending.shift()
  }

  async readFileChunk(request: { shareId: string; fileId: string; offset: number; length: number }): Promise<IncomingShareFileChunk> {
    if (!request || typeof request !== "object") throw new Error("Invalid incoming share request")
    const shareId = text(request.shareId)
    const fileId = text(request.fileId)
    const { offset, length } = request
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0 || length > MAX_CHUNK_BYTES) {
      throw new Error("Invalid incoming share range")
    }
    const file = this.#active.get(shareId)?.get(fileId)
    if (!file) throw new Error("Incoming share file was not found")
    const handle = await open(file.path, "r")
    try {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      return { data: buffer.subarray(0, bytesRead).toString("base64"), bytes: bytesRead }
    } finally {
      await handle.close()
    }
  }

  async discard(shareId: string): Promise<void> {
    const id = text(shareId)
    const active = this.#active.get(id)
    if (!active) {
      this.#pending.splice(0, this.#pending.length, ...this.#pending.filter(share => share.id !== id))
      return
    }
    this.#active.delete(id)
    await rm(join(this.#directory, id), { recursive: true, force: true })
  }

  async close(): Promise<void> {
    this.#closed = true
    await Promise.allSettled([...this.#active.keys()].map(id => this.discard(id)))
    this.#pending.length = 0
  }
}

const queuedManifestPaths: string[] = []
let manifestHandler: ((manifestPath: string) => void) | undefined

/** Routes macOS `ai.yetonother.deskfleet://share` URLs delivered before or after app startup. */
export function receiveIncomingShareUrl(value: string): boolean {
  let url: URL
  try { url = new URL(value) } catch { return false }
  if (url.protocol !== "ai.yetanother.deskfleet:" || url.host !== "share" || url.username || url.password) return false
  const manifest = url.searchParams.get("manifest")?.trim()
  if (!manifest || manifest.includes("\0") || !isAbsolute(manifest)) return true
  if (manifestHandler) manifestHandler(manifest)
  else queuedManifestPaths.push(manifest)
  return true
}

export function setIncomingShareManifestHandler(handler: ((manifestPath: string) => void) | undefined): void {
  manifestHandler = handler
  if (!handler) return
  for (const path of queuedManifestPaths.splice(0)) handler(path)
}

/** Registers the renderer-facing handoff API owned by the main process. */
export function provideIncomingShare(container: Container, options: { userData: string; onChange?: () => void }) {
  return provide(container, incomingShareCoreKey, {
    dependsOn: { ctx: mainIpcCoreKey },
    build({ dependsOn, on, effect }) {
      const controller = new IncomingShareController(options.userData, options.onChange)
      effect(() => handleApi(dependsOn.ctx, incomingShareEvents, {
        takePending: () => controller.takePending() ?? null,
        readFileChunk: request => controller.readFileChunk(request),
        discard: async shareId => { await controller.discard(text(shareId)) },
      }))
      on("stop", () => controller.close())
      return controller
    },
  })
}
