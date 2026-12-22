import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  cliAuthPath,
  extractLoginCode,
  readCliAuth,
  resolveCliAuthCredentials,
  runLoginCli,
  runLogoutCli,
  writeCliAuth,
} from "./auth-cli.ts"
import { hostConfigPath } from "./host-settings.ts"
import { runSettingsCli } from "./settings-cli.ts"

interface MockAuthServer {
  url: string
  requests: Array<{ method: string; path: string; auth?: string; body?: unknown }>
  failLogout?: boolean
  failExchange?: boolean
  close(): void
}

async function startMockAuthServer(options: {
  token?: string
  verifier?: string
  code?: string
} = {}): Promise<MockAuthServer> {
  const token = options.token ?? "secret-cli-session-token-999"
  const verifier = options.verifier ?? "pkce-verifier-secret-123"
  const code = options.code ?? "one-time-login-code-456"
  const requests: MockAuthServer["requests"] = []
  let lastReturnTo = ""
  const state: MockAuthServer = {
    url: "",
    requests,
    close: () => {},
  }

  const server = createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += String(chunk)
    const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : undefined
    requests.push({ method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization, body: parsed })

    if (req.method === "POST" && req.url === "/api/auth/start") {
      assert.equal(parsed?.client, "cli")
      lastReturnTo = String(parsed?.returnTo ?? "")
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({
        authorizationUrl: `${state.url}/auth/desktop?attempt=attempt-1&client=cli`,
        loginVerifier: verifier,
      }))
      return
    }
    if (req.method === "POST" && req.url === "/api/auth/exchange") {
      if (state.failExchange) {
        res.writeHead(401, { "Content-Type": "text/plain" })
        res.end(`sensitive-backend-error ${token}`)
        return
      }
      assert.equal(parsed?.code, code)
      assert.equal(parsed?.loginVerifier, verifier)
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify({
        token,
        user: { id: "user-1", email: "alice@example.com", name: "Alice" },
        expiresAt: "2027-01-01T00:00:00.000Z",
      }))
      return
    }
    if (req.method === "POST" && req.url === "/api/auth/logout") {
      if (state.failLogout) {
        res.writeHead(500, { "Content-Type": "text/plain" })
        res.end(`logout-error ${token}`)
        return
      }
      res.writeHead(204).end()
      return
    }
    if (req.method === "POST" && req.url?.startsWith("/api/teams/")) {
      const rpc = parsed as { method: string; params: unknown }
      if (rpc.method === "providerList") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({
          providers: [{ id: "codex-1", name: "Codex", env: { API_KEY: "super-secret" } }],
        }))
        return
      }
    }
    if (req.method === "GET" && req.url?.startsWith("/auth/desktop")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ returnTo: `${lastReturnTo}#loginCode=${code}` }))
      return
    }
    res.writeHead(404).end()
  })

  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address === "object")
  state.url = `http://127.0.0.1:${address.port}`
  state.close = () => { server.close(); server.closeAllConnections() }
  return state
}

test("login completes browser loopback PKCE flow, persists 0600 cli-auth.json, and never leaks secrets", async context => {
  const dir = await mkdtemp(join(tmpdir(), "df-cli-auth-"))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const server = await startMockAuthServer()
  context.after(() => server.close())

  const stdout: string[] = []
  const stderr: string[] = []
  await runLoginCli(["--server-url", server.url], {
    env: { DESKFLEET_DAEMON_DIRECTORY: dir },
    log: line => stdout.push(line),
    errorLog: line => stderr.push(line),
    openBrowser: async authUrl => {
      const desktopResp = await fetch(authUrl)
      const { returnTo } = await desktopResp.json() as { returnTo: string }
      const callbackUrl = new URL(returnTo)
      const code = new URLSearchParams(callbackUrl.hash.slice(1)).get("loginCode")
      assert.ok(code)
      const pageResp = await fetch(`${callbackUrl.origin}${callbackUrl.pathname}`)
      assert.equal(pageResp.status, 200)
      assert.match(await pageResp.text(), /\/auth\/complete/u)
      const completeResp = await fetch(`${callbackUrl.origin}/auth/complete`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Origin": callbackUrl.origin,
        },
        body: new URLSearchParams({ code }).toString(),
      })
      assert.equal(completeResp.status, 200)
    },
  })

  const output = stdout.join("\n")
  const errors = stderr.join("\n")
  assert.ok(!output.includes("secret-cli-session-token-999"), "stdout must never contain token")
  assert.ok(!output.includes("pkce-verifier-secret-123"), "stdout must never contain verifier")
  assert.ok(!errors.includes("secret-cli-session-token-999"), "stderr must never contain token")
  assert.ok(!errors.includes("pkce-verifier-secret-123"), "stderr must never contain verifier")

  const summary = JSON.parse(output) as { serverUrl: string; user: { id: string; email: string; name: string } }
  assert.equal(summary.serverUrl, server.url)
  assert.deepEqual(summary.user, { id: "user-1", email: "alice@example.com", name: "Alice" })

  const saved = await readCliAuth(dir)
  assert.deepEqual(saved, {
    serverUrl: server.url,
    token: "secret-cli-session-token-999",
    user: { id: "user-1", email: "alice@example.com", name: "Alice" },
  })

  if (process.platform !== "win32") {
    const fileStat = await stat(cliAuthPath(dir))
    assert.equal(fileStat.mode & 0o777, 0o600)
  }
  await assert.rejects(readFile(hostConfigPath(dir), "utf8"), { code: "ENOENT" })
})

test("login falls back to manual callback URL paste when browser launch fails", async context => {
  const dir = await mkdtemp(join(tmpdir(), "df-cli-auth-headless-"))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const server = await startMockAuthServer({ code: "manual-code-789", token: "headless-token-abc" })
  context.after(() => server.close())

  const stdout: string[] = []
  const stderr: string[] = []
  async function* pastedInput() {
    yield "not-a-valid-url with spaces\n"
    yield "http://127.0.0.1:43210/auth/callback#loginCode=manual-code-789\n"
  }

  await runLoginCli(["--server-url", server.url], {
    directory: dir,
    log: line => stdout.push(line),
    errorLog: line => stderr.push(line),
    openBrowser: async () => { throw new Error("xdg-open not found") },
    input: pastedInput(),
  })

  assert.match(stderr.join("\n"), /Open this URL in your browser/u)
  assert.match(stderr.join("\n"), /Could not open a browser automatically/u)
  assert.ok(!stdout.join("\n").includes("headless-token-abc"))
  const saved = await readCliAuth(dir)
  assert.equal(saved?.token, "headless-token-abc")
})

test("settings CLI uses saved CLI login by default and allows env var overrides safely", async context => {
  const dir = await mkdtemp(join(tmpdir(), "df-cli-auth-settings-"))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const savedServer = await startMockAuthServer({ token: "saved-token-1" })
  const overrideServer = await startMockAuthServer({ token: "override-token-2" })
  context.after(() => { savedServer.close(); overrideServer.close() })

  await writeCliAuth(dir, { serverUrl: savedServer.url, token: "saved-token-1" })

  // 1. Uses saved CLI credentials via DESKFLEET_DAEMON_DIRECTORY
  const lines1: string[] = []
  await runSettingsCli(["get", "agentProviders", "--team-id", "team-1", "--machine-id", "mach-1"], {
    env: { DESKFLEET_DAEMON_DIRECTORY: dir },
    log: line => lines1.push(line),
  })
  assert.deepEqual(JSON.parse(lines1.join("\n")), [{ id: "codex-1", name: "Codex" }])
  assert.equal(savedServer.requests.at(-1)?.auth, "Bearer saved-token-1")
  assert.equal(savedServer.requests.at(-1)?.path, "/api/teams/team-1/machines/mach-1/rpc")

  // 2. Environment variables override saved credentials
  const lines2: string[] = []
  await runSettingsCli(["get", "agentProviders", "--team-id", "team-2", "--machine-id", "mach-2"], {
    directory: dir,
    env: { DESKFLEET_SERVER_URL: overrideServer.url, DESKFLEET_API_TOKEN: "override-token-2" },
    log: line => lines2.push(line),
  })
  assert.deepEqual(JSON.parse(lines2.join("\n")), [{ id: "codex-1", name: "Codex" }])
  assert.equal(overrideServer.requests.at(-1)?.auth, "Bearer override-token-2")

  // 3. Mismatched DESKFLEET_SERVER_URL without DESKFLEET_API_TOKEN must not send saved token to another server
  await assert.rejects(
    resolveCliAuthCredentials({ directory: dir, env: { DESKFLEET_SERVER_URL: overrideServer.url } }),
    /Not signed in to the requested server/u,
  )

  // 4. DESKFLEET_API_TOKEN without DESKFLEET_SERVER_URL is rejected
  await assert.rejects(
    resolveCliAuthCredentials({ directory: dir, env: { DESKFLEET_API_TOKEN: "override-token-2" } }),
    /Set DESKFLEET_SERVER_URL/u,
  )
})

test("logout revokes session when reachable, cleans up on server error, and is idempotent", async context => {
  const dir = await mkdtemp(join(tmpdir(), "df-cli-logout-"))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const server = await startMockAuthServer({ token: "logout-secret-token" })
  context.after(() => server.close())

  // 1. Revokes on server and deletes file
  await writeCliAuth(dir, { serverUrl: server.url, token: "logout-secret-token" })
  const out1: string[] = []
  await runLogoutCli([], { directory: dir, log: line => out1.push(line) })
  assert.deepEqual(JSON.parse(out1.join("\n")), {
    loggedOut: true,
    hadCredentials: true,
    serverRevoked: true,
  })
  assert.equal(server.requests.at(-1)?.path, "/api/auth/logout")
  assert.equal(server.requests.at(-1)?.auth, "Bearer logout-secret-token")
  assert.equal(await readCliAuth(dir), undefined)

  // 2. Idempotent when already logged out
  const out2: string[] = []
  await runLogoutCli([], { directory: dir, log: line => out2.push(line) })
  assert.deepEqual(JSON.parse(out2.join("\n")), {
    loggedOut: true,
    hadCredentials: false,
    serverRevoked: false,
  })

  // 3. Still deletes local file when server revocation fails
  server.failLogout = true
  await writeCliAuth(dir, { serverUrl: server.url, token: "logout-secret-token" })
  const out3: string[] = []
  await runLogoutCli([], { directory: dir, log: line => out3.push(line) })
  assert.ok(!out3.join("\n").includes("logout-secret-token"))
  assert.deepEqual(JSON.parse(out3.join("\n")), {
    loggedOut: true,
    hadCredentials: true,
    serverRevoked: false,
  })
  assert.equal(await readCliAuth(dir), undefined)

  // 4. Still removes a corrupted cli-auth.json file
  await writeFile(cliAuthPath(dir), "{not valid json", "utf8")
  const out4: string[] = []
  await runLogoutCli([], { directory: dir, log: line => out4.push(line) })
  assert.deepEqual(JSON.parse(out4.join("\n")), {
    loggedOut: true,
    hadCredentials: true,
    serverRevoked: false,
  })
  assert.equal(await readCliAuth(dir), undefined)
})

test("login errors never echo backend secrets and helpers validate inputs", async context => {
  const dir = await mkdtemp(join(tmpdir(), "df-cli-auth-errors-"))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const server = await startMockAuthServer({ token: "must-not-leak-token" })
  server.failExchange = true
  context.after(() => server.close())

  await assert.rejects(
    runLoginCli(["--server-url", server.url], {
      directory: dir,
      openBrowser: async () => {},
      input: (async function* () { yield "one-time-login-code-456\n" })(),
      errorLog: () => {},
    }),
    error => {
      assert.ok(error instanceof Error)
      assert.equal(error.message, "Authentication exchange failed (HTTP 401)")
      assert.ok(!error.message.includes("must-not-leak-token"))
      return true
    },
  )

  assert.equal(extractLoginCode("http://127.0.0.1:1234/auth/callback#loginCode=abc123"), "abc123")
  assert.equal(extractLoginCode("#loginCode=abc123"), "abc123")
  assert.equal(extractLoginCode("loginCode=abc123"), "abc123")
  assert.equal(extractLoginCode("abc123"), "abc123")
  assert.equal(extractLoginCode("http://127.0.0.1:1234/auth/callback"), undefined)
  assert.equal(extractLoginCode("two words"), undefined)

  const loginHelp: string[] = []
  await runLoginCli(["--help"], { log: line => loginHelp.push(line) })
  assert.match(loginHelp.join("\n"), /deskfleet-daemon login/u)

  const logoutHelp: string[] = []
  await runLogoutCli(["--help"], { log: line => logoutHelp.push(line) })
  assert.match(logoutHelp.join("\n"), /deskfleet-daemon logout/u)
})
