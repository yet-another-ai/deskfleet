import { defineDynamic, defineMcpClientConnection } from "eve/connections"
import { gatewayUrl, hasCaller } from "../lib/gateway.ts"

export default defineDynamic(ctx => {
  if (!hasCaller(ctx.session)) return null
  const url = gatewayUrl("/api/super-agent/mcp")
  return defineMcpClientConnection({
    url,
    instanceKey: url,
    description: "Discover this Team's machines, inspect their Workspaces and Agent providers, dispatch Sessions and use tools on consenting machines.",
    protocolVersionDiscovery: false,
    // Eve forwards the active turn's principal on each MCP request, even
    // when a shared conversation continues under another member's login.
    forwardPrincipal: true,
    auth: {
      principalType: "app",
      getToken: async () => {
        const token = process.env.DESKFLEET_SUPER_AGENT_SECRET
        if (!token) throw new Error("Set DESKFLEET_SUPER_AGENT_SECRET for DeskFleet machine access")
        return { token }
      },
    },
  })
})
