import assert from "node:assert/strict"
import { test } from "node:test"
import {
  CURSOR_ACP_ARGUMENT, CURSOR_DEFAULT_COMMANDS, CURSOR_IDENTITY_PATTERN, cursorPlugin, cursorProcess,
  isCursorDateHashVersion,
} from "./index.ts"

test("Cursor discovery keeps classic names and adds the Grok Build CLI alias", () => {
  assert.deepEqual([...CURSOR_DEFAULT_COMMANDS], ["cursor-agent", "agent", "grok"])
  assert.deepEqual(cursorPlugin.setup?.defaultCommands, [...CURSOR_DEFAULT_COMMANDS])
  assert.equal(CURSOR_ACP_ARGUMENT, "acp")
  assert.equal(cursorProcess({ name: "Cursor", env: {} }).command, "agent")
  assert.deepEqual(cursorProcess({ name: "Cursor", binaryPath: "/tools/grok", env: {} }).args, ["acp"])
})

test("Cursor identity accepts classic Cursor and Grok Build 2.x, not legacy Grok", () => {
  assert.match("Start the Cursor Agent", CURSOR_IDENTITY_PATTERN)
  assert.match("cursor-agent 2026.11.11-b912975", CURSOR_IDENTITY_PATTERN)
  assert.match("grok 2.0.9 (a43f92cc35ed, public 1.0.100) [unified]", CURSOR_IDENTITY_PATTERN)
  assert.doesNotMatch("Grok 1.2.3", CURSOR_IDENTITY_PATTERN)
  assert.doesNotMatch("grok 0.1.0", CURSOR_IDENTITY_PATTERN)
  assert.doesNotMatch("grok 1.0.95", CURSOR_IDENTITY_PATTERN)
})

test("Cursor update checks do not compare unified SemVer against date-hash feeds", () => {
  assert.equal(isCursorDateHashVersion("2026.11.11-b912975"), true)
  assert.equal(isCursorDateHashVersion("2.0.9"), false)
  assert.equal(cursorPlugin.update?.isVersionNewer?.("2.0.9", "2026.11.11-bbbbbbb"), false)
  assert.equal(cursorPlugin.update?.isVersionNewer?.("2026.11.09-aaaaaaa", "2026.11.11-bbbbbbb"), true)
  assert.equal(cursorPlugin.update?.compareVersions?.("2.0.9", "2026.11.11-bbbbbbb"), 0)
})
