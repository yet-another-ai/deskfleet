import { spawn } from "node:child_process"
import { access, constants, realpath } from "node:fs/promises"
import { delimiter, dirname, extname, join, resolve } from "node:path"

export const ASKPASS_VARIABLES = ["SSH_ASKPASS", "SUDO_ASKPASS", "GIT_ASKPASS"] as const
export type AskpassVariable = typeof ASKPASS_VARIABLES[number]

function canonical(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path
}

async function executable(path: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const names = process.platform === "win32" && !extname(path) ? [path, path + ".exe"] : [path]
  const directories = /[/\\]/u.test(path) ? [""] : (env.PATH ?? "").split(delimiter)
  for (const directory of directories) {
    for (const name of names) {
      const found = await realpath(resolve(directory, name)).catch(() => undefined)
      if (found && await access(found, constants.X_OK).then(() => true, () => false)) return found
    }
  }
  return undefined
}

/** Execute in the calling terminal, with no broker credentials inherited by the child. */
export async function originalAnswer(path: string, prompt: string, env: NodeJS.ProcessEnv, wrapper: string):
Promise<{ answer: string } | { reason: string }> {
  const command = await executable(path, env)
  if (!command) return { reason: "missing" }
  const own = await realpath(wrapper).catch(() => wrapper)
  if (canonical(command) === canonical(own)
    || ASKPASS_VARIABLES.some(name => canonical(command) === canonical(join(dirname(own), name.toLowerCase() + (process.platform === "win32" ? ".exe" : ""))))) {
    return { reason: "recursive" }
  }
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^DESKFLEET_ASKPASS_/iu.test(key)))
  for (const name of ASKPASS_VARIABLES) {
    const original = env[`DESKFLEET_ASKPASS_ORIGINAL_${name}`]
    if (original) childEnv[name] = original
    else delete childEnv[name]
  }
  return new Promise(resolve => {
    const child = spawn(command, [prompt], { env: childEnv, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
    const chunks: Buffer[] = []
    let bytes = 0
    const stop = (reason: string) => {
      child.stdout.destroy()
      child.kill("SIGKILL")
      resolve({ reason })
    }
    // Bound this invocation even if a grandchild inherits its stdout pipe.
    const timer = setTimeout(() => stop("timed out"), 3000)
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > 64 * 1024) stop("output too large")
      else chunks.push(chunk)
    })
    child.once("error", error => {
      clearTimeout(timer)
      resolve({ reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable" })
    })
    child.once("close", code => {
      clearTimeout(timer)
      const answer = Buffer.concat(chunks).toString("utf8").split(/[\r\n]/u, 1)[0]
      if (code !== 0) resolve({ reason: "declined" })
      else resolve(answer ? { answer } : { reason: "empty" })
    })
  })
}
