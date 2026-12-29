//! Durable agent records shared by the daemon and transactional store.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    AgentCommandId, AgentElicitationId, AgentInputId, AgentPermissionId, AgentSequence,
    AgentSessionId, AgentTurnId, MachineId, WorkspaceId,
};

macro_rules! states {
    ($(#[$enum_attr:meta])* $name:ident { $($(#[$variant_attr:meta])* $variant:ident => $wire:literal),+ $(,)? }) => {
        $(#[$enum_attr])*
        #[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
        pub enum $name {
            $($(#[$variant_attr])* #[serde(rename = $wire)] $variant),+
        }

        impl $name {
            pub const fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $wire),+ }
            }
        }
    };
}

states!(ActorKind {
    LocalToken => "local_token",
    User => "user",
    System => "system",
});
states!(ActorVia {
    Mcp => "mcp",
    SuperAgentMcp => "super_agent_mcp",
});
states!(SessionOriginKind {
    Delegated => "delegated",
    Fork => "fork",
});
states!(
    /// Sessions recorded before the execution context was selectable used a worktree.
    #[derive(Default)]
    SessionContext {
        #[default]
        Worktree => "worktree",
        Directory => "directory",
    }
);

states!(SessionLifecycle {
    Provisioning => "provisioning",
    Ready => "ready",
    ProvisionFailed => "provision_failed",
    Deleting => "deleting",
});
states!(
    #[derive(Default)]
    ArchiveState {
        #[default]
        Active => "active",
        Archiving => "archiving",
        Archived => "archived",
    }
);

states!(RunState {
    Starting => "starting",
    Running => "running",
    Stopping => "stopping",
    Stopped => "stopped",
    Interrupted => "interrupted",
    Failed => "failed",
});
states!(CommandStatus {
    Accepted => "accepted",
    Completed => "completed",
    Rejected => "rejected",
    Failed => "failed",
    Uncertain => "uncertain",
});
states!(InputState {
    Pending => "pending",
    Dispatching => "dispatching",
    Delivered => "delivered",
    Failed => "failed",
    Withdrawn => "withdrawn",
    Uncertain => "uncertain",
});
states!(RequestedDelivery {
    Backlog => "backlog",
    Steer => "steer",
});
states!(ActualDelivery {
    TurnStart => "turn_start",
    Steer => "steer",
});
states!(TurnState {
    Starting => "starting",
    Running => "running",
    Cancelling => "cancelling",
    Completed => "completed",
    Cancelled => "cancelled",
    Interrupted => "interrupted",
    Failed => "failed",
});
states!(TurnLimitCode {
    TurnLimitReached => "turn_limit_reached",
    AuthorityUnavailable => "authority_unavailable",
});
states!(PermissionState {
    Pending => "pending",
    Resolved => "resolved",
    Cancelled => "cancelled",
});
states!(ElicitationState {
    Pending => "pending",
    Resolved => "resolved",
    Cancelled => "cancelled",
});
states!(EventKind {
    Session => "session",
    Run => "run",
    Input => "input",
    Turn => "turn",
    Permission => "permission",
    Elicitation => "elicitation",
    Acp => "acp",
    Command => "command",
});

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineReference {
    pub origin_id: String,
    pub id: MachineId,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentActor {
    pub kind: ActorKind,
    /// When set, an Agent used this principal's authority through MCP.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<ActorVia>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_machine: Option<MachineReference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    pub steering: bool,
    pub resume: bool,
    #[serde(default)]
    pub fork: bool,
    /// Whether the provider accepts directories beyond the Session's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additional_directories: Option<bool>,
}

/// Immutable lineage pointing to the parent or forked source Session.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionOrigin {
    pub kind: SessionOriginKind,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub owner_agent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_seq: Option<String>,
}

/// One person who has opened a Session. Repeat visits keep the first record.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionViewer {
    pub user_id: String,
    pub seen_at: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionRecord {
    pub id: AgentSessionId,
    /// Absent for machine-scoped Sessions started without a Workspace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    pub title: String,
    /// A user rename takes precedence over later provider title updates.
    #[serde(default)]
    pub title_customized: bool,
    /// A generated worktree, or the Workspace's own directories used in place.
    #[serde(default)]
    pub context: SessionContext,
    pub lifecycle: SessionLifecycle,
    /// Independent of provisioning and provider process state.
    #[serde(default)]
    pub archive_state: ArchiveState,
    /// Consumption captured from the source when this Session was forked.
    #[serde(default)]
    pub inherited_turn_count: u32,
    /// Central admission generation retained until the Session is deleted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admission_generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_limit_reason: Option<String>,
    /// Only an explicit allowance rejection supports an upgrade prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_limit_code: Option<TurnLimitCode>,
    pub last_event_seq: AgentSequence,
    /// Timestamp of the latest user input or assistant message; absent until a message is recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_at: Option<String>,
    /// Latest terminal turn event; absent until a turn finishes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_completed_seq: Option<AgentSequence>,
    /// Shared history watermark acknowledged by a person opening this Session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_read_seq: Option<AgentSequence>,
    /// Completion sequence explicitly marked unread by a person; cleared on read or a newer completion.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marked_unread_seq: Option<AgentSequence>,
    /// Journal sequence where the current provider's configuration began.
    /// Earlier configuration and commands belong to a previous Agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configuration_since_seq: Option<AgentSequence>,
    /// People who have opened this Session. Absent until the first authenticated visit.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub viewers: Vec<SessionViewer>,
    /// Whether this Session automatically approves permission requests on the daemon.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub yolo: bool,
    /// Actor that enabled YOLO mode for this Session, used for permission audit attribution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yolo_actor: Option<AgentActor>,
    /// Whether this Session acts as a Team Super Agent with cross-workspace delegation.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub super_agent: bool,
    /// Machine resource locks held by a busy MCP-dispatched Session.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resource_locks: Vec<String>,
    /// Actor recorded with the creation command. Absent on older Sessions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<AgentActor>,
    /// Immutable parent or fork source captured at creation time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<SessionOrigin>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<AgentCapabilities>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRun {
    pub session_id: AgentSessionId,
    pub generation: u64,
    pub state: RunState,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommand {
    pub id: AgentCommandId,
    pub operation_id: String,
    pub actor: AgentActor,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<AgentSessionId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    pub method: String,
    pub params: Map<String, Value>,
    pub is_canonical: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflicting_command_id: Option<AgentCommandId>,
    pub status: CommandStatus,
    #[serde(
        default,
        deserialize_with = "present_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub received_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInput {
    pub id: AgentInputId,
    pub session_id: AgentSessionId,
    pub submission_command_id: AgentCommandId,
    pub author: AgentActor,
    pub content: Vec<Value>,
    pub accepted_seq: AgentSequence,
    pub state: InputState,
    pub requested_delivery: RequestedDelivery,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_turn_id: Option<AgentTurnId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatch_command_id: Option<AgentCommandId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatcher: Option<AgentActor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_delivery: Option<ActualDelivery>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<AgentTurnId>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivered_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Input content is immutable. Store the two decisions needed by subsequent
/// prompts once, so dispatch never has to deserialize prior message bodies.
/// Mirrors adhd-command.ts and the composer marker in branch-naming.ts.
pub fn prompt_flags(content: &[Value]) -> (Option<bool>, bool) {
    let mut texts = content.iter().filter(|block| block["type"] == "text");
    let provider = |block: &Value| block["_meta"]["deskfleet/composerProvider"].is_string();
    let Some(first) = texts.next() else {
        return (None, true);
    };
    if provider(first) {
        return (None, false);
    }
    let ordinary = !texts.any(provider);
    if first["_meta"]["deskfleet/adhdReplyStyle"] == true {
        return (None, ordinary);
    }
    let text = first["text"].as_str().unwrap_or_default().trim();
    if text.eq_ignore_ascii_case("stop adhd mode") || text.eq_ignore_ascii_case("normal mode") {
        return (Some(false), ordinary && content.len() != 1);
    }
    let command = text.split_whitespace().next().unwrap_or_default();
    if command.eq_ignore_ascii_case("/i-have-adhd") || command.eq_ignore_ascii_case("$i-have-adhd")
    {
        return (
            Some(true),
            ordinary && (content.len() != 1 || command.len() != text.len()),
        );
    }
    (None, ordinary)
}

/// The configured model at turn creation, rather than individual provider calls.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTurnModel {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTurn {
    pub id: AgentTurnId,
    pub session_id: AgentSessionId,
    pub initial_input_id: AgentInputId,
    pub dispatch_command_id: AgentCommandId,
    pub run_generation: u64,
    pub state: TurnState,
    /// Set durably before provider dispatch; never cleared after dispatch begins.
    #[serde(default)]
    pub consumed: bool,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    /// Snapshot of the confirmed model selection when this turn started.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<AgentTurnModel>,
    /// Original ACP prompt-response token usage for this turn, when reported.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPermission {
    pub id: AgentPermissionId,
    pub session_id: AgentSessionId,
    pub run_generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<AgentTurnId>,
    pub request: Value,
    pub state: PermissionState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_command_id: Option<AgentCommandId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<AgentActor>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<String>,
}

/// A durable ACP question and the first response accepted for its running agent.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentElicitation {
    pub id: AgentElicitationId,
    pub session_id: AgentSessionId,
    pub run_generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<AgentTurnId>,
    pub request: Value,
    pub state: ElicitationState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_command_id: Option<AgentCommandId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<AgentActor>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<String>,
    /// The agent completed a URL flow; accepting its link alone does not complete it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventDraft {
    pub session_id: AgentSessionId,
    pub kind: EventKind,
    pub payload: Value,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<AgentTurnId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_id: Option<AgentInputId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_id: Option<AgentCommandId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_generation: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgentEvent {
    pub seq: AgentSequence,
    #[serde(flatten)]
    pub event: AgentEventDraft,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSnapshot {
    pub session: AgentSessionRecord,
    pub runs: Vec<AgentRun>,
    pub inputs: Vec<AgentInput>,
    pub turns: Vec<AgentTurn>,
    pub permissions: Vec<AgentPermission>,
    #[serde(default)]
    pub elicitations: Vec<AgentElicitation>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentCommit {
    pub session_id: Option<AgentSessionId>,
    pub expected_seq: Option<AgentSequence>,
    pub session: Option<AgentSessionRecord>,
    #[serde(default)]
    pub runs: Vec<AgentRun>,
    #[serde(default)]
    pub inputs: Vec<AgentInput>,
    #[serde(default)]
    pub turns: Vec<AgentTurn>,
    #[serde(default)]
    pub permissions: Vec<AgentPermission>,
    #[serde(default)]
    pub elicitations: Vec<AgentElicitation>,
    pub command: Option<AgentCommand>,
    #[serde(default)]
    pub events: Vec<AgentEventDraft>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommitResult {
    pub events: Vec<AgentEvent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<AgentSessionRecord>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentCreateSession {
    pub command: AgentCommand,
    /// Omit to create a machine-scoped Session without a Workspace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    pub provider: String,
    pub title: String,
    pub context: SessionContext,
    #[serde(default)]
    pub inherited_turn_count: u32,
    #[serde(default)]
    pub admission_generation: Option<String>,
    #[serde(default)]
    pub yolo: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yolo_actor: Option<AgentActor>,
    #[serde(default)]
    pub super_agent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<SessionOrigin>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgentCreatedSession {
    pub command: AgentCommand,
    pub session: AgentSessionRecord,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentIdentity {
    pub origin_id: String,
    pub machine_id: MachineId,
}

// JSON-RPC distinguishes a successful null result from an absent result.
fn present_json<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}
