import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { supportsSteering } from "@deskfleet/agent-core"

const requireClaude = createRequire(import.meta.url)
const claude = readFileSync(requireClaude.resolve("@agentclientprotocol/claude-agent-acp/dist/v1/acp-agent.js"), "utf8")
// 0.113.0+ resolves adapter slash-commands before the idle-turn check; the
// extracted `steer` body still closes over this module helper.
const { mayBeAdapterCommand } = requireClaude("@agentclientprotocol/claude-agent-acp/dist/adapter-command.js") as {
  mayBeAdapterCommand: (prompt: unknown) => boolean
}

function method(
  source: string,
  name: string,
  indent: number,
  sandbox: Record<string, unknown> = {},
): (this: unknown, ...args: unknown[]) => Promise<unknown> {
  const spaces = " ".repeat(indent)
  const matched = source.match(new RegExp(`^${spaces}(async )?${name}\\([^\\n]*\\) \\{[\\s\\S]*?^${spaces}\\}`, "m"))
  assert.ok(matched, `Installed adapter method ${name} exists`)
  return runInNewContext(`(${matched[0].trimStart().replace(name, `function ${name}`)})`, sandbox) as (
    this: unknown,
    ...args: unknown[]
  ) => Promise<unknown>
}

test("the installed Claude bridge advertises guarded steering and returns idle input to its host", async () => {
  const advertised = claude.match(/steering: (\{\s*supported: true,\s*supportsPromptRequired: true,\s*\})/u)
  assert.ok(advertised)
  assert.equal(supportsSteering({ protocolVersion: 1, _meta: { steering: runInNewContext(`(${advertised[1]})`) } }), true)
  const steer = method(claude, "steer", 4, { mayBeAdapterCommand })
  const session = { turnQueue: [] }
  let prompted = false
  // 0.116.0+ checks session writers before idle/active branching; this fixture
  // is not an AIR client, so the guard stays off and the opt-in idle path runs.
  const result = await steer.call({
    sessions: { root: session },
    guardsWriters() { return false },
    respawnSignedOutSession() {},
    prompt() { prompted = true },
  }, {
    sessionId: "root", prompt: [{ type: "text", text: "Follow up" }], _meta: { steering: { idleBehavior: "promptRequired" } },
  })
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { outcome: "promptRequired", reason: "noRunningTurn" })
  assert.equal(prompted, false)
  assert.deepEqual(session.turnQueue, [])
})
