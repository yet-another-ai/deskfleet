import { execFile } from "node:child_process"
import type { AuvPermissionsState } from "@deskfleet/client/onboarding"

function failure(error: string): AuvPermissionsState { return { status: "error", error } }

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function permissionsState(stdout: string, requested: boolean): AuvPermissionsState {
  let value: unknown
  try { value = JSON.parse(stdout) }
  catch { return failure("AUV returned an invalid authorization report. Try again.") }
  const report = record(value)
  if (!report || report.app_id !== "ai.moeru.auv"
    || typeof report.desktop_entry_installed !== "boolean"
    || typeof report.identity_registered !== "boolean"
    || (report.identity_error !== null && typeof report.identity_error !== "string")
    || typeof report.capture_token_present !== "boolean"
    || typeof report.input_token_present !== "boolean") {
    return failure("AUV returned an invalid authorization report. Try again.")
  }
  if (!report.desktop_entry_installed || !report.identity_registered || report.identity_error !== null) {
    return failure("AUV's desktop identity is not registered. Request authorization to set it up.")
  }
  const inputBackend = report.input_backend === undefined ? "portal" : report.input_backend
  if (inputBackend !== "portal" && inputBackend !== "wayland" && inputBackend !== "uinput") {
    return failure("AUV returned an invalid authorization report. Try again.")
  }
  const captureBackend = report.capture_backend === undefined ? "portal" : report.capture_backend
  if (captureBackend !== "portal" && captureBackend !== "wayland") {
    return failure("AUV returned an invalid authorization report. Try again.")
  }
  const interfaces = record(report.interfaces)
  if (captureBackend === "portal" && record(interfaces?.screencast)?.available === "missing") {
    return failure("The desktop does not provide the screen sharing Portal required by AUV.")
  }
  if (captureBackend === "wayland" && record(interfaces?.wayland_screencopy)?.available === "missing") {
    return failure("The desktop does not provide the Wayland screen capture protocol required by AUV.")
  }
  if (inputBackend === "portal" && record(interfaces?.remote_desktop)?.available === "missing") {
    return failure("The desktop does not provide the screen sharing and input Portals required by AUV.")
  }
  if (inputBackend === "wayland" && record(interfaces?.wayland_virtual_input)?.available === "missing") {
    return failure("The desktop does not provide the Wayland virtual input protocols required by AUV.")
  }
  // Non-portal backends (wlr-screencopy / wayland / uinput) do not produce restore tokens.
  // Saved restore tokens can still be revoked by the desktop; they are not a live permission check.
  const captureAuthorized = captureBackend !== "portal" || report.capture_token_present
  const inputAuthorized = inputBackend !== "portal" || report.input_token_present
  if (captureAuthorized && inputAuthorized) return { status: "saved" }
  return requested
    ? failure(inputBackend === "portal"
      ? "The desktop did not save screen and input authorization. It may ask again when AUV is used. Try again or skip this step."
      : "The desktop did not save screen sharing authorization. It may ask again when AUV is used. Try again or skip this step.")
    : { status: "not-requested" }
}

/** Linux owns AUV's Portal identity and consent; the desktop host only launches its doctor commands. */
export class AuvPermissionsController {
  readonly #binary: string
  readonly #abort = new AbortController()
  #pending?: Promise<AuvPermissionsState>

  constructor(binary: string) { this.#binary = binary }

  async get(): Promise<AuvPermissionsState> {
    if (this.#abort.signal.aborted) return this.#closed()
    // A read that lands mid-authorization waits for that result. Reporting a
    // transient `requesting` would leave a remounted view stuck on it after the
    // desktop dialog closes, with every control disabled.
    if (this.#pending) return this.#pending
    return this.#execute(false)
  }

  request(): Promise<AuvPermissionsState> {
    if (this.#abort.signal.aborted) return Promise.resolve(this.#closed())
    this.#pending ??= this.#execute(true).finally(() => { this.#pending = undefined })
    return this.#pending
  }

  close(): void { this.#abort.abort() }

  #closed(): AuvPermissionsState { return failure("AUV authorization is unavailable because the application is closing.") }

  async #execute(requested: boolean): Promise<AuvPermissionsState> {
    const args = requested ? ["doctor", "--portal-setup", "--portal-authorize", "--json"] : ["doctor", "--json"]
    try {
      const { promise, resolve, reject } = Promise.withResolvers<string>()
      execFile(this.#binary, args, {
        encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024,
        timeout: requested ? 150_000 : 30_000,
        signal: this.#abort.signal,
      }, (error, output) => {
        // doctor can exit non-zero after writing its report; keep that report.
        if (error && !output.trim()) reject(error)
        else resolve(output)
      })
      const stdout = await promise
      return this.#abort.signal.aborted ? this.#closed() : permissionsState(stdout, requested)
    } catch {
      if (this.#abort.signal.aborted) return this.#closed()
      // Child-process errors can contain stdout/stderr. Keep diagnostic payloads out of renderer state.
      return failure(requested
        ? "AUV authorization did not complete. Approve the desktop prompts and try again."
        : "Could not check AUV authorization. Try again.")
    }
  }
}
