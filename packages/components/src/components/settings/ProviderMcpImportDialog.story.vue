<script setup lang="ts">
import type { Vue3StorySetupApi } from "@histoire/plugin-vue"
import { getClient } from "@deskfleet/client/platform"
import type { McpServerConfig, McpServerInput } from "@deskfleet/client/mcp-servers"
import type { AgentProviderConfig, ProviderMcpServerDiscovery } from "@deskfleet/protocol/provider"
import { defineComponent, h, nextTick, provide, type PropType } from "vue"
import { accountSessionKey, useAccountSession } from "../../composables/useAccountSession.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import ProviderMcpImportDialog from "./ProviderMcpImportDialog.vue"

type Scenario = "ready" | "mixed" | "loading" | "error" | "empty" | "partial"

const provider: AgentProviderConfig = { id: "codex-work", name: "Codex", template: "codex", env: {} }
const candidates: ProviderMcpServerDiscovery["candidates"] = [
  { id: "github", name: "GitHub", source: "/Users/ada/.codex/config.toml", scope: "user", server: { name: "GitHub", enabled: true, transport: "http", url: "https://mcp.example.test/github", headers: {} } },
  { id: "docs", name: "Project docs", source: "/Users/ada/Projects/team-website/.codex/config.toml", scope: "project", projectPath: "/Users/ada/Projects/team-website", server: { name: "Project docs", enabled: true, transport: "stdio", command: "/usr/local/bin/docs-mcp", args: [], env: {} } },
  { id: "browser", name: "Browser tools", source: "/Users/ada/.codex/config.toml", scope: "user", unsupportedReason: "This server requires an Agent-managed OAuth login. Configure its credentials in DeskFleet before adding it." },
]

const DialogHost = defineComponent({
  name: "ProviderMcpImportDialogHost",
  props: {
    scenario: {
      type: String as PropType<Scenario>,
      default: "ready",
    },
    sourcePicker: {
      type: Boolean,
      default: false,
    },
  },
  setup(props) {
    const base = getClient()
    const account = useAccountSession()!
    const servers: McpServerConfig[] = props.scenario === "mixed" ? [{ ...candidates[0]!.server!, id: "existing" }] : []
    let creates = 0

    provide(platformClientKey, {
      ...base,
      providers: {
        ...base.providers,
        list: async () => ({
          revision: "story",
          templates: [],
          shellEnvironmentDefault: false,
          providers: [provider, { id: "claude-work", name: "Claude Code", template: "claude-code", env: {} }],
        }),
        discoverMcpServers: async () => {
          if (props.scenario === "loading") return new Promise(() => {})
          if (props.scenario === "error") throw new Error("Could not read Agent configuration. Check the machine connection and try again.")
          return {
            supported: true,
            candidates: props.scenario === "empty" ? [] : structuredClone(props.scenario === "mixed" ? candidates : candidates.slice(0, 2)),
            warnings: [],
          }
        },
      },
    })

    provide(accountSessionKey, {
      ...account,
      central: {
        ...account.central,
        rpc: async <T,>(_team: string, _machine: string, method: string, params: unknown): Promise<T> => {
          if (method === "mcpServerList") return { revision: "story", servers: structuredClone(servers) } as T
          if (method === "mcpServerCreate") {
            creates++
            if (props.scenario === "partial" && creates === 2) throw new Error("Could not save this server. Try importing it again.")
            const created = { ...(params as { server: McpServerInput }).server, id: `new-${creates}` }
            servers.push(created)
            return created as T
          }
          throw new Error(`Unexpected story RPC: ${method}`)
        },
      },
    })

    return () => h(ProviderMcpImportDialog, {
      provider: props.sourcePicker ? undefined : provider,
      machineName: "MacBook Pro",
    })
  },
})

function runPartialImport({ hooks }: Vue3StorySetupApi) {
  hooks.onMounted(async () => {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (document.querySelectorAll('[data-mcp-import-candidate] [role="checkbox"]').length === 2) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    for (const checkbox of document.querySelectorAll<HTMLButtonElement>('[data-mcp-import-candidate] [role="checkbox"]')) {
      checkbox.click()
    }
    await nextTick()
    document.querySelector<HTMLButtonElement>("[data-mcp-import-selected]")?.click()
  })
}
</script>

<template>
  <Story title="Settings/ProviderMcpImportDialog" auto-props-disabled>
    <Variant title="Ready">
      <DialogHost scenario="ready" />
    </Variant>

    <Variant title="Mixed">
      <DialogHost scenario="mixed" />
    </Variant>

    <Variant title="Source Picker">
      <DialogHost scenario="ready" source-picker />
    </Variant>

    <Variant title="Loading">
      <DialogHost scenario="loading" />
    </Variant>

    <Variant title="Failed">
      <DialogHost scenario="error" />
    </Variant>

    <Variant title="Empty">
      <DialogHost scenario="empty" />
    </Variant>

    <Variant title="Partial" :setup-app="runPartialImport">
      <DialogHost scenario="partial" />
    </Variant>
  </Story>
</template>
