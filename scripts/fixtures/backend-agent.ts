import { gatewayInvoker, type ToolInvoker } from "../../packages/mcp/src/server.ts"
import type { AgentClient, AgentConfig, AgentConnection, AgentProvider } from "../../apps/daemon/src/acp/connection.ts"

/** Fixture ACP provider deliberately waits for approval so archive must cancel a live turn. */
export class BackendAgent implements AgentProvider {
  id = "codex"
  starts = 0
  closes = 0
  managedStarts = 0
  managedCloses = 0
  mcp?: ToolInvoker
  prompts: string[] = []
  resumes: string[] = []
  blockNextCreation = false
  blockedCreations = 0
  async connect(config: AgentConfig, client: AgentClient): Promise<AgentConnection> {
    this.starts++
    const managed = config.authentication !== "existing"
    if (managed) this.managedStarts++
    let releaseCreation: (() => void) | undefined
    return {
      initialization: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
      newSession: async params => {
        const server = params.mcpServers.find(entry => entry.name === "deskfleet")
        if (server && "env" in server) {
          const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]))
          this.mcp = gatewayInvoker(env.DESKFLEET_MCP_ENDPOINT!, env.DESKFLEET_MCP_TOKEN!)
        }
        if (managed && this.blockNextCreation) {
          this.blockNextCreation = false; this.blockedCreations++
          await new Promise<void>(resolve => { releaseCreation = resolve })
        }
        return { sessionId: "fixture-conversation", configOptions: [] }
      },
      resume: async params => { this.resumes.push(params.sessionId); return { configOptions: [] } },
      setConfigOption: async () => ({ configOptions: [] }),
      prompt: async params => {
        const prompt = params.prompt.map(block => block.type === "text" ? block.text : "").join("")
        const toolTitle = `Read fixture file for ${prompt}`
        this.prompts.push(prompt)
        await client.onUpdate({ sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Fixture Agent is waiting for approval for ${prompt}. 中文\n` },
        } })
        await client.onUpdate({ sessionId: params.sessionId, update: {
          sessionUpdate: "tool_call", toolCallId: "fixture-tool", title: toolTitle, status: "pending", rawInput: { path: "README.md" },
        } })
        const decision = await client.requestPermission!({
          sessionId: params.sessionId, toolCall: { toolCallId: "fixture-tool", title: toolTitle },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        }, new AbortController().signal)
        return { stopReason: decision.outcome.outcome === "cancelled" ? "cancelled" : "end_turn" }
      },
      steer: async () => ({ outcome: "inactive" }),
      cancel: async () => {},
      close: async () => { this.closes++; if (managed) this.managedCloses++; releaseCreation?.() },
    }
  }
}
