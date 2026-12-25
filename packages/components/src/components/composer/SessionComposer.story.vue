<script setup lang="ts">
import { getClient } from "@deskfleet/client/platform"
import type { SpeechApi, SpeechEvent } from "@deskfleet/client/speech"
import type { AgentSessionContext } from "@deskfleet/protocol/agent"
import { computed, defineComponent, h, provide, ref, type PropType } from "vue"
import { accountSessionKey, type AccountSession } from "../../composables/useAccountSession.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import type { AgentUsage } from "../../services/agent-usage.ts"
import type { ComposerAttachment } from "../../services/composer-attachments.ts"
import type { ComposerMention } from "../../services/composer-mentions.ts"
import type { SessionTarget } from "../../stores/fleet.ts"
import type { MachineSummary, WorkspaceSummary, WorktreeSummary } from "../../stores/fleet-types.ts"
import SessionComposer from "./SessionComposer.vue"

const sampleWorktree: WorktreeSummary = {
  id: "wt-sess-1",
  directories: [
    {
      path: "/workspace/.worktrees/sess-1",
      git: {
        branch: "feat/story-components",
        head: "a1b2c3d",
        changes: [
          { path: "packages/components/src/components/common/UiButton.vue", status: "modified", additions: 12, deletions: 2 },
        ],
      },
    },
  ],
  terminals: [],
}

const sampleWorkspace: WorkspaceSummary = {
  id: "ws-1",
  name: "deskfleet-monorepo",
  directories: [{ path: "/workspace/deskfleet" }],
  sessions: [],
  terminals: [],
}

const secondaryWorkspace: WorkspaceSummary = {
  id: "ws-2",
  name: "deskfleet-docs",
  directories: [{ path: "/workspace/deskfleet-docs" }],
  sessions: [],
  terminals: [],
}

const sampleMachine: MachineSummary = {
  id: "machine-1",
  name: "MacBook Pro (Studio)",
  local: true,
  online: true,
  desktop: true,
  terminals: [],
  sessions: [],
  workspaces: [sampleWorkspace, secondaryWorkspace],
}

const remoteWorkspace: WorkspaceSummary = {
  id: "ws-remote-1",
  name: "cloud-control-plane",
  directories: [{ path: "/srv/cloud-control-plane" }],
  sessions: [],
  terminals: [],
}

const remoteMachine: MachineSummary = {
  id: "machine-2",
  name: "Linux Build Server",
  local: false,
  online: true,
  desktop: false,
  terminals: [],
  sessions: [],
  workspaces: [remoteWorkspace],
}

const sampleMachines: MachineSummary[] = [sampleMachine, remoteMachine]

const newSessionTarget: SessionTarget = {
  machine: sampleMachine,
  workspace: sampleWorkspace,
}

const machineOnlyTarget: SessionTarget = {
  machine: sampleMachine,
}

const existingSessionTarget: SessionTarget = {
  machine: sampleMachine,
  workspace: sampleWorkspace,
  session: {
    id: "sess-1",
    title: "Add Story for UI components",
    provider: "Claude Code",
    providerIcon: "claude",
    providerTemplate: "claude-code",
    archiveState: "active",
    context: "worktree",
    worktree: sampleWorktree,
  },
  worktree: sampleWorktree,
}

const sampleAttachments: ComposerAttachment[] = [
  {
    id: "att-1",
    kind: "machine_file",
    name: "uno.config.ts",
    path: "/workspace/deskfleet/packages/components/uno.config.ts",
    uri: "file:///workspace/deskfleet/packages/components/uno.config.ts",
    size: 3_420,
  },
  {
    id: "att-2",
    kind: "pasted_text",
    text: "stack trace line 1\nstack trace line 2",
    lines: 42,
  },
]

const sampleMentions: ComposerMention[] = [
  {
    id: "men-1",
    start: 6,
    end: 21,
    token: "$vueuse-functions",
    reference: {
      kind: "skill",
      id: "vueuse-functions",
      name: "vueuse-functions",
      invocation: "$vueuse-functions",
      providerId: "claude-code",
    },
  },
]

const existingSessionUsage: AgentUsage = {
  sessionUpdate: "usage_update",
  used: 64_200,
  size: 200_000,
  cost: {
    amount: 0.38,
    currency: "USD",
  },
}

const activeTurnUsage: AgentUsage = {
  sessionUpdate: "usage_update",
  used: 142_000,
  size: 200_000,
}

const SessionComposerHarness = defineComponent({
  name: "SessionComposerHarness",
  props: {
    initialLocation: { type: Object as PropType<SessionTarget | null>, default: () => newSessionTarget },
    showTarget: { type: Boolean, default: true },
    disabled: { type: Boolean, default: false },
    submitting: { type: Boolean, default: false },
    activeTurn: { type: Boolean, default: false },
    canSteer: { type: Boolean, default: false },
    canCancel: { type: Boolean, default: false },
    initialDraft: { type: String, default: "" },
    initialAttachments: { type: Array as PropType<ComposerAttachment[]>, default: () => [] },
    initialMentions: { type: Array as PropType<ComposerMention[]>, default: () => [] },
    initialContext: { type: String as PropType<AgentSessionContext>, default: "directory" },
    initialBaseBranch: { type: String, default: "main" },
    initialCwd: { type: String as PropType<string | undefined>, default: undefined },
    usage: { type: Object as PropType<AgentUsage | undefined>, default: undefined },
    connectionStatus: { type: String as PropType<"connected" | "connecting" | "offline" | "error" | undefined>, default: undefined },
  },
  setup(props) {
    const location = ref<SessionTarget | null>(props.initialLocation)
    const draft = ref(props.initialDraft)
    const attachments = ref<ComposerAttachment[]>([...props.initialAttachments])
    const mentions = ref<ComposerMention[]>([...props.initialMentions])
    const context = ref<AgentSessionContext>(props.initialContext)
    const baseBranch = ref<string | undefined>(props.initialBaseBranch)
    const cwd = ref<string | undefined>(props.initialCwd)
    const connectionErrorOpen = ref(false)

    function selectMachine(machineId: string): void {
      const machine = sampleMachines.find(item => item.id === machineId)
      if (machine) location.value = { machine, workspace: machine.workspaces[0] }
    }

    function selectWorkspace(workspaceId: string | null): void {
      if (!location.value) return
      if (workspaceId === null) {
        location.value = { machine: location.value.machine }
        return
      }
      const workspace = location.value.machine.workspaces.find(item => item.id === workspaceId)
      if (workspace) location.value = { ...location.value, workspace }
    }

    provide(accountSessionKey, {
      machines: ref(sampleMachines.map(machine => ({ id: machine.id, teamId: "team-1", name: machine.name, online: machine.online }))),
      localMachineId: computed(() => sampleMachine.id),
      selectMachine,
    } as unknown as AccountSession)

    return () =>
      h(SessionComposer, {
        location: location.value,
        showTarget: props.showTarget,
        disabled: props.disabled,
        submitting: props.submitting,
        activeTurn: props.activeTurn,
        canSteer: props.canSteer,
        canCancel: props.canCancel,
        usage: props.usage,
        connectionStatus: props.connectionStatus,
        connectionErrorOpen: connectionErrorOpen.value,
        onToggleConnectionError: () => {
          connectionErrorOpen.value = !connectionErrorOpen.value
        },
        modelValue: draft.value,
        "onUpdate:modelValue": (value: string) => {
          draft.value = value
        },
        attachments: attachments.value,
        "onUpdate:attachments": (value: ComposerAttachment[]) => {
          attachments.value = value
        },
        mentions: mentions.value,
        "onUpdate:mentions": (value: ComposerMention[]) => {
          mentions.value = value
        },
        context: context.value,
        "onUpdate:context": (value: AgentSessionContext) => {
          context.value = value
        },
        baseBranch: baseBranch.value,
        "onUpdate:baseBranch": (value: string | undefined) => {
          baseBranch.value = value
        },
        cwd: cwd.value,
        "onUpdate:cwd": (value: string | undefined) => {
          cwd.value = value
        },
        onSelectMachine: selectMachine,
        onSelectWorkspace: selectWorkspace,
      })
  },
})

const VoiceInputHarness = defineComponent({
  name: "VoiceInputHarness",
  setup() {
    const draft = ref("")
    let emit: ((event: SpeechEvent) => void) | undefined
    const text = "Please review the latest changes."
    // Deterministic microphone samples for the story; production uses SpeechApi levels.
    const speech: SpeechApi = {
      status: async () => ({ supported: true }),
      onEvent: (listener) => {
        emit = listener
        return () => {
          emit = undefined
        }
      },
      start: async ({ sessionId }) => {
        emit?.({ type: "started", sessionId })
        for (const level of [0.1, 0.2, 0.4, 0.7, 0.5, 0.3, 0.2, 0.4, 0.8, 1, 0.8, 0.6, 0.3, 0.1, 0.2, 0.5, 0.4, 0.2]) {
          emit?.({ type: "level", level, sessionId })
        }
        emit?.({ type: "result", text, final: false, sessionId })
      },
      stop: async (sessionId) => {
        emit?.({ type: "result", text, final: true, sessionId })
        emit?.({ type: "ended", sessionId })
      },
      cancel: async () => {},
    }
    provide(platformClientKey, { ...getClient(), speech })
    return () =>
      h(SessionComposer, {
        location: existingSessionTarget,
        showTarget: false,
        modelValue: draft.value,
        "onUpdate:modelValue": (value: string) => {
          draft.value = value
        },
      })
  },
})
</script>

<template>
  <Story title="Domain/Agent Session/SessionComposer" auto-props-disabled>
    <Variant title="New Session With Target Bar">
      <SessionComposerHarness />
    </Variant>

    <Variant title="Working Directory Workspace Default">
      <SessionComposerHarness
        initial-context="directory"
        initial-draft="Inspect the default workspace directory."
      />
    </Variant>

    <Variant title="Working Directory Machine Home">
      <SessionComposerHarness
        :initial-location="machineOnlyTarget"
        initial-context="directory"
        initial-draft="Start without a workspace."
      />
    </Variant>

    <Variant title="Working Directory Custom">
      <SessionComposerHarness
        initial-context="directory"
        initial-cwd="/workspace/deskfleet/packages/components"
        initial-draft="Work in the chosen package directory."
      />
    </Variant>

    <Variant title="Prepare Directory With Changes">
      <SessionComposerHarness
        initial-context="directory"
        initial-draft="Start the next task from the latest default branch."
      />
    </Variant>

    <Variant title="Existing Session With Attachments And Usage">
      <SessionComposerHarness
        :initial-location="existingSessionTarget"
        :show-target="false"
        initial-draft="Apply $vueuse-functions to simplify the keyboard listener."
        :initial-attachments="sampleAttachments"
        :initial-mentions="sampleMentions"
        :usage="existingSessionUsage"
      />
    </Variant>

    <Variant title="Active Turn With Steer And Cancel">
      <SessionComposerHarness
        :initial-location="existingSessionTarget"
        :show-target="false"
        active-turn
        can-steer
        can-cancel
        initial-draft="Also export the Story type from each file."
        :usage="activeTurnUsage"
      />
    </Variant>

    <Variant title="Voice Input">
      <VoiceInputHarness />
    </Variant>

    <Variant title="Connection Connecting">
      <SessionComposerHarness
        :initial-location="existingSessionTarget"
        :show-target="false"
        disabled
        connection-status="connecting"
      />
    </Variant>

    <Variant title="Connection Offline">
      <SessionComposerHarness
        :initial-location="{ ...existingSessionTarget, machine: { ...sampleMachine, online: false, lastSeen: '2026-10-28T09:15:00Z' } }"
        :show-target="false"
        disabled
        connection-status="offline"
      />
    </Variant>

    <Variant title="Connection Error">
      <SessionComposerHarness
        :initial-location="existingSessionTarget"
        :show-target="false"
        disabled
        connection-status="error"
      />
    </Variant>
  </Story>
</template>
