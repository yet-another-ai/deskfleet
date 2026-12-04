import { constants } from "node:fs"
import { open, stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { TextDecoder } from "node:util"
import { z } from "zod"
import { validateCatalogParams } from "@deskfleet/protocol/catalog"
import { validateProviderId } from "@deskfleet/protocol/provider"

const nonEmpty = z.string().refine(v => v.trim().length > 0)
const MAX_READ_BYTES = 256 * 1024
const MAX_EXCERPT_CHARS = 32_000
const DEFAULT_MAX_LINES = 150
const MAX_LINES_LIMIT = 400

const workspaceUpdateSchema = z.strictObject({
  workspaceId: nonEmpty,
  name: nonEmpty,
  directories: z.array(z.strictObject({ path: nonEmpty })).min(1),
})

const workspaceDeleteSchema = z.strictObject({
  workspaceId: nonEmpty,
})

const fileListSchema = z.strictObject({
  path: nonEmpty.optional(),
})

const fileReadTextSchema = z.strictObject({
  path: nonEmpty,
  startLine: z.number().int().min(1).default(1),
  maxLines: z.number().int().min(1).max(MAX_LINES_LIMIT).default(DEFAULT_MAX_LINES),
})

const remoteScheduleListSchema = z.strictObject({
  workspaceId: nonEmpty.optional(),
})

const remoteScheduleCreateSchema = z.strictObject({
  workspaceId: nonEmpty,
  schedule: z.record(z.string(), z.unknown()),
})

const remoteScheduleUpdateSchema = z.strictObject({
  scheduleId: nonEmpty,
  changes: z.record(z.string(), z.unknown()),
})

const remoteScheduleIdSchema = z.strictObject({
  scheduleId: nonEmpty,
})

const providerIdSchema = z.strictObject({
  provider: nonEmpty,
})

export function validateWorkspaceUpdate(params: Record<string, unknown>) {
  const parsed = workspaceUpdateSchema.parse(params)
  validateCatalogParams("workspaceUpdate", parsed)
  return parsed
}

export function validateWorkspaceDelete(params: Record<string, unknown>) {
  const parsed = workspaceDeleteSchema.parse(params)
  validateCatalogParams("workspaceDelete", parsed)
  return parsed
}

export function validateFileList(params: Record<string, unknown>) {
  return fileListSchema.parse(params)
}

export function validateFileReadText(params: Record<string, unknown>) {
  const parsed = fileReadTextSchema.parse(params)
  if (!isAbsolute(parsed.path) || parsed.path.includes("\0")) {
    throw new Error("An absolute file path is required")
  }
  return parsed
}

export function validateRemoteScheduleList(params: Record<string, unknown>) {
  return remoteScheduleListSchema.parse(params)
}

export function validateRemoteScheduleCreate(params: Record<string, unknown>) {
  return remoteScheduleCreateSchema.parse(params)
}

export function validateRemoteScheduleUpdate(params: Record<string, unknown>) {
  return remoteScheduleUpdateSchema.parse(params)
}

export function validateRemoteScheduleId(params: Record<string, unknown>) {
  return remoteScheduleIdSchema.parse(params)
}

export function validateProviderTarget(params: Record<string, unknown>) {
  const parsed = providerIdSchema.parse(params)
  validateProviderId(parsed.provider)
  return parsed
}

export async function readBoundedTextFile(params: {
  path: string
  startLine: number
  maxLines: number
}): Promise<{
  path: string
  startLine: number
  endLine: number
  totalLines: number
  truncated: boolean
  text: string
}> {
  const info = await stat(params.path)
  if (!info.isFile()) throw new Error("Path is not a regular file")
  const handle = await open(params.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const byteBudget = params.startLine > 1 ? 2 * 1024 * 1024 : MAX_READ_BYTES
    const length = Math.min(info.size, byteBudget)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    const slice = buffer.subarray(0, bytesRead)
    if (slice.includes(0)) throw new Error("Binary files cannot be read with fileReadText")
    const byteTruncated = info.size > bytesRead
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(slice, { stream: byteTruncated })
    const lines = decoded.split(/\r?\n/u)
    const startIdx = params.startLine - 1
    if (startIdx >= lines.length && lines.length > 0) {
      return {
        path: params.path,
        startLine: params.startLine,
        endLine: lines.length,
        totalLines: lines.length,
        truncated: byteTruncated,
        text: "",
      }
    }
    const selected = lines.slice(startIdx, startIdx + params.maxLines)
    let text = selected.join("\n")
    let charTruncated = false
    if (text.length > MAX_EXCERPT_CHARS) {
      text = text.slice(0, MAX_EXCERPT_CHARS)
      charTruncated = true
    }
    const endLine = startIdx + selected.length
    return {
      path: params.path,
      startLine: params.startLine,
      endLine,
      totalLines: lines.length,
      truncated: byteTruncated || charTruncated || endLine < lines.length,
      text,
    }
  } finally {
    await handle.close()
  }
}
