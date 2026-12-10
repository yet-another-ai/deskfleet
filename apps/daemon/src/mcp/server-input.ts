import { isAbsolute } from "node:path"
import type { McpDetectedHttpProtocol, McpHttpProtocol, McpServerInput } from "@deskfleet/protocol/mcp-servers"

// Local executable paths are validated by the daemon that will launch them.
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected MCP server settings")
  return value as Record<string, unknown>
}
function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`Invalid MCP ${field}`)
  return value.trim()
}
function strings(value: unknown, header = false): Record<string, string> {
  const entries = Object.entries(object(value))
  for (const [key, value] of entries) {
    if (!(header ? /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u : /^[A-Za-z_][A-Za-z0-9_]*$/u).test(key)) throw new Error(header ? "Invalid MCP header name" : "Invalid MCP environment variable name")
    if (typeof value !== "string" || value.includes("\0") || (header && /[\r\n]/u.test(value))) throw new Error("Invalid MCP setting value")
  }
  return Object.fromEntries(entries) as Record<string, string>
}
function httpProtocol(value: unknown): McpHttpProtocol | undefined {
  if (value === undefined || value === "auto") return undefined
  if (value === "streamable-http" || value === "sse") return value
  throw new Error("Unknown MCP HTTP protocol")
}
export function detectedHttpProtocol(value: unknown): McpDetectedHttpProtocol | undefined {
  if (value === "streamable-http" || value === "sse") return value
  return undefined
}
export function validateMcpServerId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new Error("Invalid MCP server ID")
}

export function mcpServerInput(value: unknown, allowBuiltIn = false): McpServerInput {
  const input = object(value)
  const name = text(input.name, "server name")
  if (name.length > 128) throw new Error("MCP server names must have at most 128 characters")
  if (name.toLowerCase() === "deskfleet") throw new Error("The built-in DeskFleet MCP server is always enabled and cannot be replaced")
  if (!allowBuiltIn && name.toLowerCase() === "auv") throw new Error("The built-in AUV MCP server cannot be replaced")
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new Error("Invalid MCP enabled setting")
  const enabled = input.enabled !== false
  if (input.transport === "stdio") {
    if (Object.keys(input).some(key => !["name", "enabled", "transport", "command", "args", "env"].includes(key))) throw new Error("Unknown stdio MCP setting")
    const command = text(input.command, "command")
    if (!isAbsolute(command)) throw new Error("Use an absolute executable path for a stdio MCP server")
    if (!Array.isArray(input.args) || input.args.some(arg => typeof arg !== "string" || arg.includes("\0"))) throw new Error("MCP arguments must be a list of strings")
    return { name, enabled, transport: "stdio", command, args: [...input.args] as string[], env: strings(input.env) }
  }
  if (input.transport !== "http") throw new Error("Unknown MCP transport")
  if (Object.keys(input).some(key => !["name", "enabled", "transport", "url", "headers", "protocol"].includes(key))) throw new Error("Unknown HTTP MCP setting")
  const url = new URL(text(input.url, "URL"))
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error("Use an HTTP or HTTPS MCP URL, with credentials in headers")
  const protocol = httpProtocol(input.protocol)
  return {
    name,
    enabled,
    transport: "http",
    url: url.toString(),
    headers: strings(input.headers, true),
    ...(protocol ? { protocol } : {}),
  }
}
