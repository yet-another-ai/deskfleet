import type { GitFileChange } from "@deskfleet/protocol/git"

export interface ChangeDirectory {
  name: string
  /** Repository-relative directory path, without a trailing slash. */
  path: string
  directories: ChangeDirectory[]
  files: GitFileChange[]
}

export interface ChangeTree {
  directories: ChangeDirectory[]
  files: GitFileChange[]
}

export interface ChangeTreeRow {
  type: "directory" | "file"
  depth: number
  name: string
  path: string
  /** Set for directories. True when the row's children are hidden. */
  collapsed?: boolean
  change?: GitFileChange
}

export interface BuildChangeTreeOptions {
  /** Collapse chains of directories that contain only one child directory and no files. */
  compress?: boolean
}

export interface ChangeTreeFilterOptions {
  caseSensitive?: boolean
  wholeWord?: boolean
  regex?: boolean
}

function compareName(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" })
}

function fileName(path: string): string {
  const index = path.lastIndexOf("/")
  return index < 0 ? path : path.slice(index + 1)
}

function sortDirectory(directory: ChangeDirectory): void {
  directory.directories.sort((left, right) => compareName(left.name, right.name))
  directory.files.sort((left, right) => compareName(fileName(left.path), fileName(right.path)))
  for (const child of directory.directories) sortDirectory(child)
}

function compressDirectory(directory: ChangeDirectory): ChangeDirectory {
  const directories = directory.directories.map(compressDirectory)
  if (directories.length === 1 && directory.files.length === 0) {
    const only = directories[0]!
    return {
      name: `${directory.name}/${only.name}`,
      path: only.path,
      directories: only.directories,
      files: only.files,
    }
  }
  return { name: directory.name, path: directory.path, directories, files: directory.files }
}

/**
 * Group repository-relative Git paths into directories, with folders before files.
 * Single-child directory chains are shown as one row by default (`apps/daemon/src`).
 */
export function buildChangeTree(changes: readonly GitFileChange[], options: BuildChangeTreeOptions = {}): ChangeTree {
  const root: ChangeDirectory = { name: "", path: "", directories: [], files: [] }
  for (const change of changes) {
    const parts = change.path.split("/").filter(part => part.length > 0)
    const name = parts.pop()
    if (!name) continue
    let node = root
    let path = ""
    for (const part of parts) {
      path = path ? `${path}/${part}` : part
      let child = node.directories.find(directory => directory.name === part)
      if (!child) {
        child = { name: part, path, directories: [], files: [] }
        node.directories.push(child)
      }
      node = child
    }
    node.files.push(change)
  }
  sortDirectory(root)
  const compress = options.compress ?? true
  return {
    directories: (compress ? root.directories.map(compressDirectory) : root.directories),
    files: root.files,
  }
}

function collectChanges(tree: ChangeTree): GitFileChange[] {
  const changes: GitFileChange[] = [...tree.files]
  const visit = (node: ChangeTree): void => {
    for (const directory of node.directories) {
      changes.push(...directory.files)
      visit(directory)
    }
  }
  visit(tree)
  return changes
}

/** Build a path matcher for file filtering. Returns null for an empty query and throws on invalid regex. */
export function changePathMatcher(query: string, options: ChangeTreeFilterOptions = {}): RegExp | null {
  const term = query.trim()
  if (!term) return null
  const flags = options.caseSensitive ? "" : "i"
  if (options.regex) return new RegExp(term, flags)
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(options.wholeWord ? `\\b${escaped}\\b` : escaped, flags)
}

/** Filter a change tree by file path, keeping the matching files and their compressed directories. */
export function filterChangeTree(tree: ChangeTree, query: string, options: ChangeTreeFilterOptions = {}): ChangeTree {
  let matcher: RegExp | null
  try {
    matcher = changePathMatcher(query, options)
  } catch {
    return tree
  }
  if (!matcher) return tree
  return buildChangeTree(collectChanges(tree).filter(change => matcher.test(change.path)))
}

/** Visible rows for a tree, skipping children of collapsed directories. */
export function flattenChangeTree(
  tree: ChangeTree,
  collapsed: Readonly<Record<string, true>>,
  directoryKey: (path: string) => string,
): ChangeTreeRow[] {
  const rows: ChangeTreeRow[] = []
  const visit = (node: ChangeTree, depth: number): void => {
    for (const directory of node.directories) {
      rows.push({
        type: "directory",
        depth,
        name: directory.name,
        path: directory.path,
        collapsed: collapsed[directoryKey(directory.path)] === true,
      })
      if (!collapsed[directoryKey(directory.path)]) visit(directory, depth + 1)
    }
    for (const change of node.files) {
      rows.push({ type: "file", depth, name: fileName(change.path), path: change.path, change })
    }
  }
  visit(tree, 0)
  return rows
}
