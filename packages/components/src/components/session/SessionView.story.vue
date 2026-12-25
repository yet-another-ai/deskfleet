<script setup lang="ts">
import type { AgentActor, AgentInput, AgentSnapshot } from "@deskfleet/protocol/agent"
import { defineComponent, h, onUnmounted } from "vue"
import { storySessionSnapshot } from "../../../histoire/fixtures.ts"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import SessionView from "../../views/SessionView.vue"

const sessionId = "story-release-notes"
const person: AgentActor = { kind: "user", userId: "user-1" }
const agent: AgentActor = { ...person, via: "mcp" }
const superAgent: AgentActor = { ...person, via: "super_agent_mcp" }

function input(seq: number, author: AgentActor, text: string, state: "delivered" | "pending" = "delivered"): AgentInput {
  return {
    id: `input-${seq}`,
    sessionId,
    submissionCommandId: `cmd-${seq}`,
    acceptedSeq: String(seq),
    author,
    content: [{ type: "text", text }],
    state,
    requestedDelivery: "backlog",
    createdAt: `2026-10-29T14:0${seq}:00Z`,
  }
}

const McpAttributionDemo = defineComponent({
  name: "SessionViewMcpAttributionDemo",
  setup() {
    const agents = useAgentSessionsStore()
    const snapshot: AgentSnapshot = {
      session: {
        ...storySessionSnapshot.session,
        id: sessionId,
        context: "directory",
        title: "Release notes",
        lastEventSeq: "4",
        createdBy: superAgent,
      },
      inputs: [
        input(1, agent, "List the changes since the last release."),
        input(2, superAgent, "Group the changes by feature."),
        input(3, person, "Lead with the new session controls."),
        input(4, superAgent, "Draft a short upgrade note.", "pending"),
      ],
      runs: [],
      turns: [],
      permissions: [],
      elicitations: [],
    }
    const events = snapshot.inputs.map(payload => ({
      sessionId,
      seq: payload.acceptedSeq,
      kind: "input" as const,
      payload,
      createdAt: payload.createdAt,
    }))
    agents.sessions[sessionId] = snapshot.session
    agents.views[sessionId] = { snapshot, events, loading: false, error: null, historySeq: "4", snapshotSeq: "4" }
    // The preview owns its Session and never joins a live channel.
    const { attend, leave } = agents
    agents.attend = id => id === sessionId ? Promise.resolve(true) : attend(id)
    agents.leave = id => id === sessionId ? Promise.resolve() : leave(id)

    onUnmounted(() => {
      Object.assign(agents, { attend, leave })
      delete agents.views[sessionId]
      delete agents.sessions[sessionId]
      delete agents.drafts[sessionId]
    })

    return () => h(
      "div",
      { class: "mx-auto flex h-[calc(100dvh-2rem)] min-h-0 max-w-4xl flex-col overflow-hidden rounded-xl border border-ui-border bg-ui-canvas" },
      [h(SessionView, { sessionId })],
    )
  },
})

function createConnectionDemo(name: string, options: { state: "connecting" | "error"; online: boolean; error?: string }) {
  return defineComponent({
    name,
    setup() {
      const account = useAccountSession()
      const agents = useAgentSessionsStore()
      const fleet = useFleetStore()
      const prev = {
        state: agents.state,
        error: agents.error,
        online: fleet.localDesktopTarget.online,
        machines: account?.machines.value.map(machine => ({ ...machine })),
        open: agents.open,
        attend: agents.attend,
        leave: agents.leave,
      }
      const snapshot: AgentSnapshot = {
        session: { ...storySessionSnapshot.session, id: sessionId, context: "directory", title: "Release notes", lastEventSeq: "2" },
        inputs: [
          input(1, person, "List the changes since the last release."),
          input(2, person, "Summarize any breaking protocol changes."),
        ],
        runs: [],
        turns: [],
        permissions: [],
        elicitations: [],
      }
      const events = snapshot.inputs.map(payload => ({
        sessionId,
        seq: payload.acceptedSeq,
        kind: "input" as const,
        payload,
        createdAt: payload.createdAt,
      }))
      agents.sessions[sessionId] = snapshot.session
      agents.views[sessionId] = { snapshot, events, loading: false, syncing: false, error: null, historySeq: "2", snapshotSeq: "2" }
      agents.open = id => id === sessionId ? Promise.resolve() : prev.open(id)
      agents.attend = id => id === sessionId ? Promise.resolve(true) : prev.attend(id)
      agents.leave = id => id === sessionId ? Promise.resolve() : prev.leave(id)
      fleet.localDesktopTarget = { ...fleet.localDesktopTarget, online: options.online }
      if (account) {
        account.machines.value = account.machines.value.map(machine =>
          machine.id === fleet.targetId ? { ...machine, online: options.online } : machine,
        )
      }
      agents.state = options.state
      agents.error = options.error ?? null

      onUnmounted(() => {
        agents.open = prev.open
        agents.attend = prev.attend
        agents.leave = prev.leave
        agents.state = prev.state
        agents.error = prev.error
        fleet.localDesktopTarget = { ...fleet.localDesktopTarget, online: prev.online }
        if (account && prev.machines) account.machines.value = prev.machines
        delete agents.views[sessionId]
        delete agents.sessions[sessionId]
        delete agents.drafts[sessionId]
      })

      return () => h(
        "div",
        { class: "mx-auto flex h-[calc(100dvh-2rem)] min-h-0 max-w-4xl flex-col overflow-hidden rounded-xl border border-ui-border bg-ui-canvas" },
        [h(SessionView, { sessionId })],
      )
    },
  })
}

const ConnectionConnectingDemo = createConnectionDemo("SessionViewConnectionConnectingDemo", { state: "connecting", online: true })
const ConnectionOfflineDemo = createConnectionDemo("SessionViewConnectionOfflineDemo", { state: "error", online: false, error: "The machine is offline" })
const ConnectionErrorDemo = createConnectionDemo("SessionViewConnectionErrorDemo", {
  state: "error",
  online: true,
  error: "Agent DataChannel failed\nICE connection state changed to disconnected after 30s.",
})
</script>

<template>
  <Story title="Views/SessionView" :meta="{ layout: 'fullscreen' }" auto-props-disabled>
    <Variant title="MCP Attribution">
      <McpAttributionDemo />
    </Variant>

    <Variant title="Connection Connecting">
      <ConnectionConnectingDemo />
    </Variant>

    <Variant title="Connection Offline">
      <ConnectionOfflineDemo />
    </Variant>

    <Variant title="Connection Error">
      <ConnectionErrorDemo />
    </Variant>
  </Story>
</template>
