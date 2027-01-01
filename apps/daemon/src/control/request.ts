import { DESKTOP_PERMISSION_KINDS, MAX_LOCAL_MESSAGE_BYTES, type ControlMethod, type ControlMethods, type ControlRequest, type DesktopStart } from "@deskfleet/protocol/control"
import { object, sessionId, uint } from "./validation.ts"

function desktopOptions(params: Record<string, unknown>): void {
  uint(params.displayId, "display ID")
  if (params.emulatorId !== undefined) {
    if (typeof params.emulatorId !== "string" || !/^[A-Za-z0-9_.-]{1,256}$/u.test(params.emulatorId)) {
      throw new Error("Invalid Android emulator ID")
    }
  }
  if (params.audio !== undefined && typeof params.audio !== "boolean") throw new Error("Invalid desktop audio setting")
  if (params.control !== undefined && typeof params.control !== "boolean") throw new Error("Invalid desktop control setting")
  if (params.forceCodec !== undefined && typeof params.forceCodec !== "boolean") throw new Error("Invalid force codec setting")
  if (params.preview !== undefined && typeof params.preview !== "boolean") throw new Error("Invalid preview setting")
  if (params.fps !== undefined) uint(params.fps, "frame rate", true)
  if (params.bitrateBps !== undefined) uint(params.bitrateBps, "bitrate", true)
  if (params.maxWidth !== undefined || params.maxHeight !== undefined) {
    for (const key of ["maxWidth", "maxHeight"]) {
      uint(params[key], "desktop preview dimensions", true)
      if ((params[key] as number) < 2) throw new Error("Invalid desktop preview dimensions")
    }
  }
}

/**
 * Desktop start options the backend relays from a client. The backend sends an omitted
 * option as JSON null, but the native binding treats only undefined as absent.
 */
export function validateRelayedDesktopStart(value: unknown): Omit<DesktopStart, "sessionId"> {
  const params = object(value)
  const options = { displayId: params.displayId, fps: params.fps ?? undefined, bitrateBps: params.bitrateBps ?? undefined,
    ...(params.emulatorId == null ? {} : { emulatorId: params.emulatorId }),
    ...(params.forceCodec == null ? {} : { forceCodec: params.forceCodec }),
    ...(params.maxWidth == null ? {} : { maxWidth: params.maxWidth }),
    ...(params.maxHeight == null ? {} : { maxHeight: params.maxHeight }),
    ...(params.audio === undefined || params.audio === null ? {} : { audio: params.audio }),
    ...(params.control === undefined || params.control === null ? {} : { control: params.control }),
    ...(params.preview === undefined || params.preview === null ? {} : { preview: params.preview }) }
  desktopOptions(options)
  return options as Omit<DesktopStart, "sessionId">
}

function validateControlParams<M extends ControlMethod>(method: M, value: unknown): ControlMethods[M]["params"] {
  const params = object(value)
  switch (method) {
    case "permissionRequest":
      if (!DESKTOP_PERMISSION_KINDS.some(kind => kind === params.permission)) throw new Error("Unknown system permission")
      break
    case "permissionsRefresh":
      break
    case "hello":
      if (typeof params.token !== "string") throw new Error("Missing authentication token")
      break
    case "centralEnroll":
      for (const key of ["serverUrl", "machineId", "teamId", "token", "originId"]) {
        if (typeof params[key] !== "string" || !params[key] || (params[key] as string).length > 8192) throw new Error(`Invalid enrollment ${key}`)
      }
      break
    case "centralPrepareEnrollment":
      for (const key of ["serverUrl", "teamId"]) {
        if (typeof params[key] !== "string" || !params[key] || (params[key] as string).length > 8192) throw new Error(`Invalid enrollment ${key}`)
      }
      break
    case "localOpen":
      sessionId(params.peerId)
      sessionId(params.teamId)
      sessionId(params.machineId)
      if (typeof params.token !== "string" || params.token.length < 32 || params.token.length > 256) throw new Error("Invalid local channel claim token")
      break
    case "localSend":
      sessionId(params.peerId)
      if (typeof params.data !== "string" || typeof params.isString !== "boolean") throw new Error("Invalid local channel message")
      if (params.isString) {
        if (Buffer.byteLength(params.data) > MAX_LOCAL_MESSAGE_BYTES) throw new Error("Local channel message is too large")
      } else if (params.data.length > Math.ceil(MAX_LOCAL_MESSAGE_BYTES / 3) * 4 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(params.data) ||
        Buffer.from(params.data, "base64").length > MAX_LOCAL_MESSAGE_BYTES) throw new Error("Invalid local channel binary message")
      break
    case "localClose":
      sessionId(params.peerId)
      break
    case "localAck":
      sessionId(params.peerId)
      if (!Number.isSafeInteger(params.sequence) || (params.sequence as number) < 1) throw new Error("Invalid local channel acknowledgement")
      break
    case "capabilities":
      if (params.preview !== undefined && typeof params.preview !== "boolean") throw new Error("Invalid desktop preview flag")
      break
    case "shutdown":
      if (params.autoContinue !== undefined && typeof params.autoContinue !== "boolean") {
        throw new Error("Invalid shutdown autoContinue setting")
      }
      if (params.continuePrompt !== undefined) {
        if (typeof params.continuePrompt !== "string" || !params.continuePrompt.trim() || Buffer.byteLength(params.continuePrompt) > 16 * 1024) {
          throw new Error("Invalid shutdown continuePrompt setting")
        }
      }
      break
    case "centralStatus":
    case "catalogList":
    case "desktopDisconnect":
      break
    default: {
      const operation = typeof method === "string" && /^[A-Za-z][A-Za-z0-9]{0,127}$/u.test(method) ? `: ${method}` : ""
      throw new Error(`Unknown local daemon operation${operation}`)
    }
  }
  return params as unknown as ControlMethods[M]["params"]
}

/** A usable ID lets the server report operation errors without dropping the connection. */
export function readControlEnvelope(value: unknown) {
  const request = object(value)
  if (!Number.isSafeInteger(request.id) || (request.id as number) < 0) throw new Error("Invalid request ID")
  return { id: request.id as number, method: request.method, params: request.params }
}

export function parseControlRequest(request: ReturnType<typeof readControlEnvelope>): ControlRequest {
  const method = request.method as ControlMethod
  const params = validateControlParams(method, request.params)
  return { id: request.id, method, params } as ControlRequest
}
