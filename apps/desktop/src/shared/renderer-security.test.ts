import { expect, test } from "vitest"
import {
  BUNDLED_REMOTE_CONTROL_MINI_URL,
  BUNDLED_RENDERER_URL,
  BUNDLED_TRANSFER_MINI_URL,
  DEVELOPMENT_REMOTE_CONTROL_MINI_URL,
  DEVELOPMENT_RENDERER_URL,
  DEVELOPMENT_TRANSFER_MINI_URL,
  isMainRendererUrl,
  isRemoteControlMiniRendererUrl,
  isTransferMiniRendererUrl,
  resolveRendererEntrypoint,
  resolveRemoteControlMiniUrl,
  resolveTransferMiniUrl,
} from "./renderer-security.ts"

test("packaged builds ignore the development renderer URL", () => {
  expect(resolveRendererEntrypoint(true, "http://evil.example/")).toEqual({
    url: BUNDLED_RENDERER_URL,
    mode: "bundle",
  })
})

test("development accepts only the loopback Vite server", () => {
  expect(resolveRendererEntrypoint(false, DEVELOPMENT_RENDERER_URL).mode).toBe("development")
  expect(() => resolveRendererEntrypoint(false, "http://localhost:5173/")).toThrow()
})

test("the main renderer is identified independently of its route", () => {
  expect(isMainRendererUrl(`${BUNDLED_RENDERER_URL}#/workspaces`)).toBe(true)
  expect(isMainRendererUrl(`${DEVELOPMENT_RENDERER_URL}#/`)).toBe(true)
  expect(isMainRendererUrl(`${BUNDLED_RENDERER_URL}?inject=1`)).toBe(false)
  expect(isMainRendererUrl("deskfleet-app://bundle/other.html")).toBe(false)
  expect(isMainRendererUrl("https://bundle/index.html")).toBe(false)
})

test("the transfer mini document is a separate, narrowly identified renderer", () => {
  expect(isTransferMiniRendererUrl(BUNDLED_TRANSFER_MINI_URL)).toBe(true)
  expect(isTransferMiniRendererUrl(DEVELOPMENT_TRANSFER_MINI_URL)).toBe(true)
  expect(isTransferMiniRendererUrl(`${BUNDLED_TRANSFER_MINI_URL}#anything`)).toBe(true)
  expect(isTransferMiniRendererUrl(`${BUNDLED_TRANSFER_MINI_URL}?inject=1`)).toBe(false)
  expect(isTransferMiniRendererUrl(BUNDLED_RENDERER_URL)).toBe(false)
  expect(isMainRendererUrl(BUNDLED_TRANSFER_MINI_URL)).toBe(false)
  expect(isTransferMiniRendererUrl("https://127.0.0.1:5173/transfer-mini.html")).toBe(false)
})

test("the transfer mini URL stays on the renderer entrypoint origin", () => {
  expect(resolveTransferMiniUrl({ url: BUNDLED_RENDERER_URL, mode: "bundle" })).toBe(BUNDLED_TRANSFER_MINI_URL)
  expect(resolveTransferMiniUrl({ url: DEVELOPMENT_RENDERER_URL, mode: "development" })).toBe(DEVELOPMENT_TRANSFER_MINI_URL)
})

test("the remote-control indicator has its own renderer document identity", () => {
  expect(isRemoteControlMiniRendererUrl(BUNDLED_REMOTE_CONTROL_MINI_URL)).toBe(true)
  expect(isRemoteControlMiniRendererUrl(DEVELOPMENT_REMOTE_CONTROL_MINI_URL)).toBe(true)
  expect(isRemoteControlMiniRendererUrl(BUNDLED_RENDERER_URL)).toBe(false)
  expect(isMainRendererUrl(BUNDLED_REMOTE_CONTROL_MINI_URL)).toBe(false)
  expect(resolveRemoteControlMiniUrl(resolveRendererEntrypoint(false, DEVELOPMENT_RENDERER_URL))).toBe(DEVELOPMENT_REMOTE_CONTROL_MINI_URL)
  expect(resolveRemoteControlMiniUrl(resolveRendererEntrypoint(true, undefined))).toBe(BUNDLED_REMOTE_CONTROL_MINI_URL)
})
