#!/usr/bin/env node
import { createInterface } from "node:readline"

// The real bundled ACP adapter starts this CLI with app-server and initializes it over stdio.
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.0.0")
} else if (process.argv.includes("app-server")) {
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line)
    if (request.id !== undefined) {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "custom-codex rejected the provider test" } }))
    }
  }
}
