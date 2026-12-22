import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { parseArgs } from "node:util"
import { HttpCentralClient, HttpError, type SavedAccount } from "@deskfleet/client/http-central"
import { centralUrl } from "@deskfleet/protocol/central"
import { daemonControlDirectory } from "../control/discovery.ts"

const CLI_AUTH_FILE = "cli-auth.json"
const LOGIN_TIMEOUT_MS = 5 * 60_000
const MISSING_LOGIN_CODE = "Sign-in failed. The browser did not return a login code."
const CALLBACK_PAGE = `<!doctype html><html><meta charset="utf-8"><title>DeskFleet</title><body><p id="status">Signing in…</p><form method="post" action="/auth/complete"><input type="hidden" name="code"></form><form method="post" action="/auth/failed"><input type="hidden" name="reason"></form><script>const code=new URLSearchParams(location.hash.slice(1)).get('loginCode');history.replaceState(null,'','/auth/callback');const forms=document.querySelectorAll('form');if(code){forms[0].elements.code.value=code;forms[0].submit();}else{forms[1].elements.reason.value='missing_code';forms[1].submit();}</script></body></html>`
const NOOP_SOCKET = () => ({ readyState: 3 as const, send() {}, close() {}, onopen: null, onmessage: null, onerror: null, onclose: null, addEventListener() {} })

export interface CliAuthUser {
  id: string
  email?: string
  name?: string
}

export interface CliAuthRecord {
  serverUrl: string
  token: string
  user?: CliAuthUser
}

export interface CliAuthDependencies {
  directory?: string
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  openBrowser?: (url: string) => Promise<void>
  input?: AsyncIterable<string | Uint8Array> | NodeJS.ReadableStream
  log?: (line: string) => void
  errorLog?: (line: string) => void
  timeoutMs?: number
}

export const cliAuthPath = (directory = daemonControlDirectory()): string => join(directory, CLI_AUTH_FILE)

function resolveDirectory(directory?: string, env: NodeJS.ProcessEnv = process.env): string {
  return directory ?? (env.DESKFLEET_DAEMON_DIRECTORY || daemonControlDirectory())
}

function parseUser(value: unknown): CliAuthUser | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const { id, email, name } = value as Record<string, unknown>
  if (typeof id !== "string" || !id) return undefined
  return {
    id,
    ...(typeof email === "string" && email ? { email } : {}),
    ...(typeof name === "string" && name ? { name } : {}),
  }
}

function parseCliAuthRecord(value: unknown): CliAuthRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Saved CLI auth file is invalid. Run 'deskfleet-daemon login' or 'deskfleet-daemon logout'.")
  }
  const { serverUrl, token, user } = value as Record<string, unknown>
  if (typeof serverUrl !== "string" || typeof token !== "string" || !token.trim()) {
    throw new Error("Saved CLI auth file is invalid. Run 'deskfleet-daemon login' or 'deskfleet-daemon logout'.")
  }
  const parsedUser = parseUser(user)
  return { serverUrl: centralUrl(serverUrl), token: token.trim(), ...(parsedUser ? { user: parsedUser } : {}) }
}

export async function readCliAuth(directory = daemonControlDirectory()): Promise<CliAuthRecord | undefined> {
  try {
    return parseCliAuthRecord(JSON.parse(await readFile(cliAuthPath(directory), "utf8")))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new Error("Saved CLI auth file is invalid. Run 'deskfleet-daemon login' or 'deskfleet-daemon logout'.")
  }
}

export async function writeCliAuth(directory: string, record: CliAuthRecord): Promise<CliAuthRecord> {
  const validated = parseCliAuthRecord(record)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = cliAuthPath(directory), temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(validated, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
  return validated
}

export async function clearCliAuth(directory = daemonControlDirectory()): Promise<void> {
  await rm(cliAuthPath(directory), { force: true })
}

export async function resolveCliAuthCredentials(options: { directory?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ serverUrl: string; token: string }> {
  const env = options.env ?? process.env
  const envServer = env.DESKFLEET_SERVER_URL?.trim()
  const envToken = env.DESKFLEET_API_TOKEN?.trim()
  if (envServer && envToken) return { serverUrl: centralUrl(envServer), token: envToken }
  if (envToken) throw new Error("Set DESKFLEET_SERVER_URL when using DESKFLEET_API_TOKEN")
  const saved = await readCliAuth(resolveDirectory(options.directory, env))
  if (envServer) {
    const normalized = centralUrl(envServer)
    if (saved?.serverUrl === normalized) return { serverUrl: normalized, token: saved.token }
    throw new Error("Not signed in to the requested server. Run 'deskfleet-daemon login --server-url <url>' or set DESKFLEET_API_TOKEN.")
  }
  if (saved) return { serverUrl: saved.serverUrl, token: saved.token }
  throw new Error("Not signed in. Run 'deskfleet-daemon login --server-url <url>' or set DESKFLEET_SERVER_URL and DESKFLEET_API_TOKEN.")
}

export function extractLoginCode(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.includes("://")) {
    try {
      const url = new URL(trimmed)
      return new URLSearchParams(url.hash.slice(1)).get("loginCode")?.trim() || url.searchParams.get("loginCode")?.trim() || undefined
    } catch { return undefined }
  }
  if (/^[#?]|^loginCode=/u.test(trimmed)) {
    return new URLSearchParams(trimmed.replace(/^[#?]/u, "")).get("loginCode")?.trim() || undefined
  }
  return /\s/u.test(trimmed) ? undefined : trimmed
}

export async function openBrowserUrl(rawUrl: string): Promise<void> {
  const url = new URL(rawUrl)
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Invalid authorization URL")
  const [file, args] = process.platform === "darwin" ? ["open", [url.toString()]]
    : process.platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url.toString()]]
    : ["xdg-open", [url.toString()]]
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { stdio: "ignore", detached: true, windowsHide: true })
    child.once("error", reject)
    child.once("spawn", () => { child.unref(); resolve() })
  })
}

async function startLoopbackReceiver() {
  let complete!: (code: string) => void, fail!: (error: Error) => void, settled = false
  const code = new Promise<string>((resolve, reject) => {
    complete = value => { if (!settled) { settled = true; resolve(value) } }
    fail = error => { if (!settled) { settled = true; reject(error) } }
  })
  void code.catch(() => {})

  const server = createServer(async (req, res) => {
    const address = server.address()
    if (!address || typeof address === "string") { res.writeHead(503).end(); return }
    const origin = `http://127.0.0.1:${address.port}`
    if (req.method === "GET" && req.url?.startsWith("/auth/callback")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin", "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; form-action 'self'" })
      res.end(CALLBACK_PAGE)
      return
    }
    if (req.method !== "POST" || req.headers.origin !== origin) { res.writeHead(404).end(); return }
    try {
      let body = ""
      for await (const chunk of req) { body += String(chunk); if (body.length > 8192) throw new Error("Invalid login response") }
      if (req.url === "/auth/complete") {
        const loginCode = new URLSearchParams(body).get("code")?.trim()
        if (!loginCode) throw new Error("Missing login code")
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end("Signed in. You can close this tab and return to your terminal.")
        complete(loginCode)
        return
      }
      if (req.url === "/auth/failed") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end("Sign-in failed. Return to your terminal and try again.")
        fail(new Error(new URLSearchParams(body).get("reason") === "missing_code" ? MISSING_LOGIN_CODE : "Sign-in failed. Return to your terminal and try again."))
        return
      }
      res.writeHead(404).end()
    } catch (error) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end("Sign-in failed.")
      fail(error instanceof Error ? error : new Error("Invalid login response"))
    }
  })

  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  const address = server.address()
  if (!address || typeof address === "string") { server.close(); throw new Error("Could not start login callback listener") }
  return { returnTo: `http://127.0.0.1:${address.port}/auth/callback`, code, complete, fail, close: () => { server.close(); server.closeAllConnections() } }
}

function attachManualCodeInput(
  input: AsyncIterable<string | Uint8Array> | NodeJS.ReadableStream,
  onCode: (code: string) => void,
  errorLog: (line: string) => void,
): () => void {
  const stream = "pipe" in input ? input : Readable.from(input)
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  rl.on("line", line => {
    const trimmed = line.trim()
    if (!trimmed) return
    const parsed = extractLoginCode(trimmed)
    if (parsed) { rl.close(); onCode(parsed) }
    else errorLog("Could not find a loginCode in the pasted input. Paste the full callback URL or login code.")
  })
  return () => { rl.close(); (stream as NodeJS.ReadableStream & { pause?: () => void }).pause?.() }
}

function createCentralClient(account: SavedAccount, persist: (next: SavedAccount) => Promise<void>, fetchFn?: typeof fetch) {
  return new HttpCentralClient({
    account,
    persist,
    authorize: async () => {},
    fetch: fetchFn,
    socket: NOOP_SOCKET,
  })
}

function sanitizeAuthError(stage: string, error: unknown): Error {
  if (error instanceof HttpError) return new Error(`${stage} failed (HTTP ${error.status})`)
  return new Error(`${stage} failed`)
}

export async function runLoginCli(args: string[], dependencies: CliAuthDependencies = {}): Promise<void> {
  const log = dependencies.log ?? console.log
  const errorLog = dependencies.errorLog ?? console.error
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { "server-url": { type: "string" }, help: { type: "boolean", short: "h" } },
  })
  if (values.help) {
    log("Usage: deskfleet-daemon login [--server-url <https://backend>]\n\nStarts a browser PKCE sign-in flow using a local loopback callback and saves\nthe CLI credential to <daemon directory>/cli-auth.json (mode 0600).")
    return
  }
  if (positionals.length > 0) throw new Error("Usage: deskfleet-daemon login [--server-url <https://backend>]")

  const env = dependencies.env ?? process.env
  const directory = resolveDirectory(dependencies.directory, env)
  const existingServerUrl = await readCliAuth(directory).then(r => r?.serverUrl, () => undefined)
  const rawServerUrl = values["server-url"]?.trim() || env.DESKFLEET_SERVER_URL?.trim() || existingServerUrl
  if (!rawServerUrl) throw new Error("Provide --server-url <https://backend> (or set DESKFLEET_SERVER_URL)")

  const serverUrl = centralUrl(rawServerUrl)
  let savedRecord: CliAuthRecord | undefined
  const client = createCentralClient({ serverUrl }, async next => {
    if (!next.token) return
    const user = parseUser(next.user)
    savedRecord = await writeCliAuth(directory, { serverUrl: next.serverUrl, token: next.token, ...(user ? { user } : {}) })
  }, dependencies.fetch)

  const receiver = await startLoopbackReceiver()
  let detachInput: (() => void) | undefined
  const timeout = setTimeout(() => receiver.fail(new Error("Sign-in timed out. Run 'deskfleet-daemon login' to try again.")), dependencies.timeoutMs ?? LOGIN_TIMEOUT_MS)

  try {
    let started: { authorizationUrl: string; loginVerifier: string }
    try { started = await client.authorizationUrl(receiver.returnTo, "cli") }
    catch (error) { throw sanitizeAuthError("Authentication start", error) }

    const authorizationUrl = new URL(started.authorizationUrl)
    if (authorizationUrl.protocol !== "https:" && authorizationUrl.protocol !== "http:") throw new Error("Invalid authorization URL")

    errorLog(`Open this URL in your browser to sign in:\n  ${authorizationUrl.toString()}`)
    try { await (dependencies.openBrowser ?? openBrowserUrl)(authorizationUrl.toString()) }
    catch { errorLog("Could not open a browser automatically. Complete sign-in in any browser, then paste the final callback URL (or loginCode) below:") }

    const manualInput = dependencies.input ?? (process.stdin.isTTY ? process.stdin : undefined)
    if (manualInput) detachInput = attachManualCodeInput(manualInput, code => receiver.complete(code), errorLog)

    const loginCode = await receiver.code
    try { await client.exchange(loginCode, started.loginVerifier) }
    catch (error) { throw sanitizeAuthError("Authentication exchange", error) }

    if (!savedRecord) throw new Error("Authentication exchange did not return a token")
    log(JSON.stringify({ serverUrl: savedRecord.serverUrl, ...(savedRecord.user ? { user: savedRecord.user } : {}) }, null, 2))
  } finally {
    clearTimeout(timeout)
    detachInput?.()
    receiver.close()
    await client.dispose()
  }
}

export async function runLogoutCli(args: string[], dependencies: CliAuthDependencies = {}): Promise<void> {
  const log = dependencies.log ?? console.log
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { help: { type: "boolean", short: "h" } } })
  if (values.help) {
    log("Usage: deskfleet-daemon logout\n\nRevokes the saved CLI session on the server when reachable and removes\n<daemon directory>/cli-auth.json.")
    return
  }
  if (positionals.length > 0) throw new Error("Usage: deskfleet-daemon logout")

  const directory = resolveDirectory(dependencies.directory, dependencies.env ?? process.env)
  let saved: CliAuthRecord | undefined
  let hadCredentials = false
  try {
    saved = await readCliAuth(directory)
    hadCredentials = saved !== undefined
  } catch {
    hadCredentials = true
  }

  let serverRevoked = false
  try {
    if (saved) {
      const client = createCentralClient({ serverUrl: saved.serverUrl, token: saved.token }, () => clearCliAuth(directory), dependencies.fetch)
      try {
        await client.logout()
        serverRevoked = true
      } catch {
        serverRevoked = false
      } finally {
        await client.dispose()
      }
    }
  } finally {
    await clearCliAuth(directory)
  }

  log(JSON.stringify({ loggedOut: true, hadCredentials, serverRevoked }, null, 2))
}
