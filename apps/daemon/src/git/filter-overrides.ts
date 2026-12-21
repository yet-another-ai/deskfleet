import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

/** Keep overrides available to Git and its children for the whole invocation. */
export async function withGitFilterOverrides<T>(names: readonly string[], work: (flags: string[]) => Promise<T>): Promise<T> {
  if (!names.length) return work([])
  const sections = names.map(name => {
    if (/[\n\0]/u.test(name)) throw new Error("Git filter names cannot contain newlines or NUL bytes")
    // Git subsection names escape only backslashes and double quotes.
    const quoted = name.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
    return `[filter "${quoted}"]\n\tclean =\n\tsmudge =\n\tprocess =\n\trequired = false\n`
  })
  const directory = resolve(await mkdtemp(join(tmpdir(), "deskfleet-git-filters-")))
  try {
    const path = join(directory, "config")
    await writeFile(path, sections.join(""), { encoding: "utf8", mode: 0o600, flag: "wx" })
    return await work(["-c", `include.path=${path}`])
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
