import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, readlink, realpath, unlink } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"

export interface CleanupFile {
  path: string
  signature: string
  digest: string
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, error => {
    if (error.code === "ENOENT") return false
    throw error
  })
}

export async function cleanupEntry(root: string, path: string) {
  const absolute = resolve(root, path)
  const parent = dirname(absolute)
  // Git emits root-relative paths. Reject lossy decoding, redirection and
  // nested repositories, including bare ones Git can report as loose files.
  if (path.includes("\uFFFD") || /(^|\/)(?:\.\.|\.git)(?:\/|$)/iu.test(path)
    || relative(root, absolute).split(sep).join("/") !== path) {
    throw new Error(`${root}: cannot safely clean ${path}`)
  }
  if (await realpath(parent) !== parent) {
    throw new Error(`${root}: cannot safely clean ${path} through a symlink directory`)
  }
  for (let directory = parent; directory !== root; directory = dirname(directory)) {
    if (dirname(directory) === directory || await exists(join(directory, ".git"))
      || (await exists(join(directory, "HEAD")) && await exists(join(directory, "objects")) && await exists(join(directory, "refs")))) {
      throw new Error(`${root}: move the nested repository at ${directory} before preparing the directory`)
    }
  }
  const entry = await lstat(absolute, { bigint: true })
  if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error(`${root}: cannot safely clean ${path}`)
  const signature = [entry.dev, entry.ino, entry.mode, entry.size, entry.mtimeNs, entry.ctimeNs].join(":")
  return { absolute, signature, symlink: entry.isSymbolicLink() }
}

// Git status only gives untracked names. Bind consent to the contents too,
// hashing symlink text without ever opening the destination.
export async function inspectCleanupFile(root: string, path: string): Promise<CleanupFile> {
  const { absolute, signature, symlink } = await cleanupEntry(root, path)
  const hash = createHash("sha256")
  if (symlink) hash.update(await readlink(absolute, { encoding: "buffer" }))
  else {
    const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
    } finally { await file.close() }
  }
  return { path, signature, digest: hash.digest("hex") }
}

export async function removeConfirmedFile(root: string, file: CleanupFile): Promise<void> {
  const { absolute, signature } = await cleanupEntry(root, file.path)
  if (signature !== file.signature) throw new Error(`${root}: ${file.path} changed during preparation. Review it again.`)
  // Even a literal git clean pathspec can recurse if another Session replaces
  // the file with a directory. unlink only removes a single directory entry.
  await unlink(absolute)
}
