import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { createServer, type AddressInfo } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { createAuthFixture, type FixtureLogin } from "./backend-auth.ts"
import { until } from "./backend-peer.ts"

/** Starts the shipped server binary against the supplied test database, without resetting it. */
export async function startBackendFixture(options: { databaseUrl?: string; binary?: string; publicUrl?: string; returnTo?: string[]; allowedOrigins?: string[] } = {}) {
  const databaseUrl = options.databaseUrl ?? process.env.TEST_DATABASE_URL
  assert.ok(databaseUrl, "Set TEST_DATABASE_URL to an isolated PostgreSQL test database")
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const binary = options.binary ?? process.env.DESKFLEET_SERVER_BINARY ?? join(root, "target/debug", process.platform === "win32" ? "deskfleet-server.exe" : "deskfleet-server")
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  const backend = `http://localhost:${port}`
  const publicUrl = options.publicUrl ?? backend
  const mailDirectory = await mkdtemp(join(tmpdir(), "deskfleet-auth-smoke-"))
  const webOrigin = options.allowedOrigins?.[0] ?? publicUrl
  const auth = createAuthFixture(mailDirectory, webOrigin)
  async function configureTurnSettings(login: FixtureLogin): Promise<void> {
    // CI reuses its database for direct and relay runs. Environment URLs only
    // seed a new database, so each smoke invocation must explicitly set its list.
    const settings = { urls: (process.env.DESKFLEET_TURN_URLS ?? "").split(",").map(url => url.trim()).filter(Boolean), allowTeamServers: true }
    const execute = promisify(execFile)
    const siteAdmin = (action: "grant" | "revoke") => execute(binary, ["site-admin", action, login.user.id], {
      cwd: root, env: { ...process.env, DATABASE_URL: databaseUrl },
    })
    await siteAdmin("grant")
    try {
      for (const method of ["PATCH", "GET"]) {
        const response = await fetch(`${backend}/api/admin/turn-settings`, {
          method, headers: { authorization: `Bearer ${login.token}`, "content-type": "application/json" },
          ...(method === "PATCH" ? { body: JSON.stringify(settings) } : {}), signal: AbortSignal.timeout(20_000),
        })
        const text = await response.text()
        assert.ok(response.ok, `${method} smoke TURN settings: ${response.status} ${text}`)
        assert.deepEqual(JSON.parse(text), settings, "Smoke TURN settings must match this run's requested URLs")
      }
    } finally { await siteAdmin("revoke") }
  }
  let diagnostics = ""
  function launch() {
    const child = spawn(binary, [], {
      cwd: root, stdio: ["ignore", "pipe", "pipe"], env: {
        ...process.env, DATABASE_URL: databaseUrl, DESKFLEET_BIND_ADDR: `127.0.0.1:${port}`, DESKFLEET_PUBLIC_URL: publicUrl,
        DESKFLEET_AUTH_WEB_URL: webOrigin, DESKFLEET_MAIL_DIRECTORY: mailDirectory, DESKFLEET_SMTP_HOST: undefined,
        DESKFLEET_DEPLOYMENT_MODE: "self-hosted", DESKFLEET_STRIPE_SECRET_KEY: undefined, DESKFLEET_STRIPE_WEBHOOK_SECRET: undefined,
        DESKFLEET_STRIPE_SOLO_PRICE_ID: undefined, DESKFLEET_STRIPE_GO_PRICE_ID: undefined, DESKFLEET_STRIPE_PRO_PRICE_ID: undefined,
        DESKFLEET_STRIPE_SOLO_YEARLY_PRICE_ID: undefined, DESKFLEET_STRIPE_GO_YEARLY_PRICE_ID: undefined, DESKFLEET_STRIPE_PRO_YEARLY_PRICE_ID: undefined,
        DESKFLEET_STRIPE_PORTAL_CONFIGURATION_ID: undefined,
        DESKFLEET_ENTERPRISE_CONTACT_EMAIL: undefined,
        DESKFLEET_WEB_ORIGINS: (options.allowedOrigins ?? []).join(","), RUST_LOG: "warn",
      },
    })
    child.stdout.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-16_000) })
    child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-16_000) })
    const exited = once(child, "close")
    void exited.catch(() => {})
    return { child, exited }
  }
  let server = launch()
  let closed = false
  async function stopServer(signal: "SIGKILL" | "SIGTERM" = "SIGKILL"): Promise<void> {
    if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill(signal)
    await server.exited.catch(() => {})
  }
  async function ready(): Promise<void> {
    await until(async () => {
      if (server.child.exitCode !== null || server.child.signalCode !== null) throw new Error(`Server exited before readiness: ${diagnostics}`)
      return fetch(`${backend}/healthz`).then(response => response.ok, () => false)
    }, Boolean, "PostgreSQL API readiness", 30_000)
  }
  async function restartServer(): Promise<void> {
    assert.ok(!closed && (server.child.exitCode !== null || server.child.signalCode !== null), "Stop the server before restarting it")
    server = launch()
    await ready()
  }
  async function close(): Promise<void> {
    if (closed) return
    closed = true
    if (server.child.exitCode === null && server.child.signalCode === null) {
      server.child.kill("SIGTERM")
      const force = setTimeout(() => server.child.kill("SIGKILL"), 5_000)
      await server.exited.catch(() => {})
      clearTimeout(force)
    }
    await rm(mailDirectory, { recursive: true, force: true })
  }
  try { await ready() } catch (error) { await close(); throw error }
  return { backend, auth, close, stopServer, restartServer, configureTurnSettings, diagnostics: () => diagnostics }
}
