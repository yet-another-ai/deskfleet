import { constants } from "node:fs"
import { open, stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { TextDecoder } from "node:util"
import { z } from "zod"
import { validateCatalogParams } from "@deskfleet/protocol/catalog"
import { validateProviderId } from "@deskfleet/protocol/provider"

const nonEmpty = z.string().refine(v => v.trim().length > 0)
const MAX_SCAN_BYTES = 16 * 1024 * 1024
const READ_CHUNK_BYTES = 64 * 1024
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
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES)
    const decoder = new TextDecoder("utf-8", { fatal: true })
    const endTarget = params.startLine + params.maxLines - 1

    let position = 0
    let byteTruncated = false
    let carry = ""
    let lineNo = 0
    let charCount = 0
    let charTruncated = false
    const selected: string[] = []

    const pushLine = (rawLine: string) => {
      lineNo += 1
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
      if (lineNo < params.startLine || lineNo > endTarget || charTruncated) return
      const prefixLen = selected.length > 0 ? 1 : 0
      const remaining = MAX_EXCERPT_CHARS - charCount - prefixLen
      if (remaining <= 0) {
        charTruncated = true
        return
      }
      if (line.length > remaining) {
        selected.push(line.slice(0, remaining))
        charCount = MAX_EXCERPT_CHARS
        charTruncated = true
      } else {
        selected.push(line)
        charCount += prefixLen + line.length
      }
    }

    while (position < info.size) {
      const remainingBudget = MAX_SCAN_BYTES - position
      if (remainingBudget <= 0) {
        byteTruncated = true
        break
      }
      const toRead = Math.min(READ_CHUNK_BYTES, remainingBudget, info.size - position)
      const { bytesRead } = await handle.read(buffer, 0, toRead, position)
      if (bytesRead === 0) break
      position += bytesRead
      const chunk = buffer.subarray(0, bytesRead)
      if (chunk.includes(0)) throw new Error("Binary files cannot be read with fileReadText")
      const isFinalChunk = position >= info.size
      const textChunk = decoder.decode(chunk, { stream: !isFinalChunk })
      const combined = carry + textChunk
      const parts = combined.split("\n")
      carry = parts.pop() ?? ""
      for (const part of parts) pushLine(part)
    }
    if (!byteTruncated && (carry.length > 0 || lineNo === 0)) {
      pushLine(carry)
    } else if (byteTruncated && carry.length > 0) {
      pushLine(carry)
    }

    if (params.startLine > lineNo && lineNo > 0) {
      return {
        path: params.path,
        startLine: params.startLine,
        endLine: lineNo,
        totalLines: lineNo,
        truncated: byteTruncated,
        text: "",
      }
    }
    const endLine = selected.length > 0 ? params.startLine + selected.length - 1 : params.startLine - 1
    return {
      path: params.path,
      startLine: params.startLine,
      endLine,
      totalLines: lineNo,
      truncated: byteTruncated || charTruncated || endLine < lineNo,
      text: selected.join("\n"),
    }
  } finally {
    await handle.close()
  }
}
