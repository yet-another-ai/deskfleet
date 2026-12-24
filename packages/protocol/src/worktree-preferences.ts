import { isAbsolute } from "pathe"
import { z } from "zod"

export const MAX_REMOVABLE_ARTIFACT_ENTRIES = 64
export const MAX_REMOVABLE_ARTIFACT_PATH_LENGTH = 256
const FORBIDDEN_SEGMENTS = new Set([".git", ".deskfleet"])

export function checkRemovableArtifactPath(value: string): string | null {
  if (!value || value.trim() !== value) return "Artifact path must be a non-empty repository-relative path without surrounding whitespace"
  if (value.length > MAX_REMOVABLE_ARTIFACT_PATH_LENGTH) return `Artifact path exceeds ${MAX_REMOVABLE_ARTIFACT_PATH_LENGTH} characters`
  if (/[\0\r\n\\]/u.test(value)) return `Artifact path must use forward slashes without NUL or newlines: ${value}`
  if (value.startsWith("/") || /^[A-Za-z]:/u.test(value) || isAbsolute(value)) return `Artifact path must be repository-relative: ${value}`
  if (value.endsWith("/") || value.includes("//")) return `Artifact path must not have trailing or empty slashes: ${value}`
  if (/[*?[\]]/u.test(value)) return `Artifact path must not contain wildcards: ${value}`
  for (const segment of value.split("/")) {
    if (segment === "." || segment === "..") return `Artifact path must not contain '.' or '..' segments: ${value}`
    if (FORBIDDEN_SEGMENTS.has(segment.toLowerCase())) return `Artifact path must not target .git or .deskfleet: ${value}`
  }
  return null
}

export const removableArtifactsSchema = z
  .array(
    z.string({ error: "Artifact path must be a string" }).superRefine((value, ctx) => {
      const message = checkRemovableArtifactPath(value)
      if (message) ctx.addIssue({ code: "custom", message })
    }),
    { error: "Removable artifacts must be an array of repository-relative paths" },
  )
  .max(MAX_REMOVABLE_ARTIFACT_ENTRIES, { error: `Removable artifacts may contain at most ${MAX_REMOVABLE_ARTIFACT_ENTRIES} entries` })
  .superRefine((items, ctx) => {
    const duplicate = items.find((item, index) => items.indexOf(item) !== index)
    if (duplicate !== undefined) ctx.addIssue({ code: "custom", message: `Duplicate removable artifact path: ${duplicate}` })
  })

export function validateRemovableArtifacts(value: unknown): string[] {
  const parsed = removableArtifactsSchema.safeParse(value)
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid removable artifacts")
  return [...parsed.data]
}

export type LocalChangesProtection = "uncommitted" | "all" | "none"
export interface WorktreePreferences {
  branchNaming: "semantic" | "session"
  cleanup: {
    archived: boolean
    merged: boolean
    inactive: boolean
    inactiveDays: number
    settled: boolean
    settledDays: number
    unchanged: boolean
    keepLocalChanges: LocalChangesProtection
    removableArtifacts: string[]
  }
}

export function defaultWorktreePreferences(): WorktreePreferences {
  return { branchNaming: "semantic", cleanup: {
    archived: true, merged: true, inactive: true, inactiveDays: 5,
    settled: true, settledDays: 6, unchanged: true, keepLocalChanges: "uncommitted",
    removableArtifacts: [],
  } }
}

export function validateWorktreePreferences(value: unknown): WorktreePreferences {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid worktree preferences")
  const input = value as Record<string, unknown>
  if (input.branchNaming !== "semantic" && input.branchNaming !== "session") throw new Error("Invalid worktree branch naming")
  if (!input.cleanup || typeof input.cleanup !== "object" || Array.isArray(input.cleanup)) throw new Error("Invalid worktree cleanup preferences")
  const cleanup = input.cleanup as Record<string, unknown>
  for (const key of ["archived", "merged", "inactive", "settled", "unchanged"]) {
    if (typeof cleanup[key] !== "boolean") throw new Error(`Invalid worktree cleanup preference: ${key}`)
  }
  for (const [key, minimum] of [["inactiveDays", 1], ["settledDays", 0]] as const) {
    if (typeof cleanup[key] !== "number" || !Number.isInteger(cleanup[key]) || cleanup[key] < minimum || cleanup[key] > 3650) {
      throw new Error(`${key} must be a whole number between ${minimum} and 3650`)
    }
  }
  if (!["uncommitted", "all", "none"].includes(cleanup.keepLocalChanges as string)) throw new Error("Invalid local changes protection")
  const removableArtifacts = cleanup.removableArtifacts === undefined ? [] : validateRemovableArtifacts(cleanup.removableArtifacts)
  // Construct plain data at the IPC boundary and drop unrelated keys.
  return { branchNaming: input.branchNaming, cleanup: {
    archived: cleanup.archived as boolean, merged: cleanup.merged as boolean,
    inactive: cleanup.inactive as boolean, inactiveDays: cleanup.inactiveDays as number,
    settled: cleanup.settled as boolean, settledDays: cleanup.settledDays as number,
    unchanged: cleanup.unchanged as boolean, keepLocalChanges: cleanup.keepLocalChanges as LocalChangesProtection,
    removableArtifacts,
  } }
}
