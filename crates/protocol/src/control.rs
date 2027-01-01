//! JSON contracts shared by authenticated clients and the machine control link.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

pub mod remote_mcp;
pub use remote_mcp::{RemoteMcpOperation, RemoteMcpRequest};

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: String,
    pub name: String,
    pub email: Option<String>,
}

/// Public runtime configuration for one DeskFleet installation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SiteSettings {
    pub site_name: String,
    pub announcement: String,
    pub allow_team_creation: bool,
    pub terms_of_service_url: String,
    pub privacy_terms_url: String,
    #[serde(default)]
    pub telemetry_enabled: bool,
}

/// Optional first-touch marketing attribution parameters consented to by the user.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MarketingAttribution {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub gclid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub gbraid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub wbraid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub utm_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub utm_medium: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub utm_campaign: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub utm_term: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub utm_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ga_client_id: Option<String>,
}

/// User consent update for product telemetry and marketing attribution.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TelemetryConsentUpdate {
    pub consented: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub attribution: Option<MarketingAttribution>,
}

/// Deployment-owned STUN endpoints, in the same order advertised on peer grants.
/// No relay credentials or Team-specific configuration are included.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NetworkConfiguration {
    pub stun_urls: Vec<String>,
}

/// Administrator-managed TURN endpoints; credentials remain deployment configuration.
/// `allow_team_servers` lets eligible Teams replace these endpoints with their own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnSettings {
    pub urls: Vec<String>,
    pub allow_team_servers: bool,
}

impl Default for TurnSettings {
    fn default() -> Self {
        Self {
            urls: Vec::new(),
            allow_team_servers: true,
        }
    }
}

/// Private administrator settings. API credentials are never returned.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudflareTurnSettings {
    pub enabled: bool,
    pub account_id: String,
    pub key_id: String,
    pub api_token_configured: bool,
    pub analytics_token_configured: bool,
}

/// Omitted tokens preserve stored credentials; empty tokens clear them.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudflareTurnSettingsUpdate {
    pub enabled: bool,
    pub account_id: String,
    pub key_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub api_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub analytics_token: Option<String>,
}

/// Whether a Team's own TURN server is used for its new peer grants.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum TeamTurnAvailability {
    Available,
    PlanRequired,
    DisabledBySite,
}

/// A Team's own TURN REST API server. The shared secret is never returned.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TeamTurnSettings {
    pub availability: TeamTurnAvailability,
    pub urls: Vec<String>,
    pub secret_configured: bool,
}

/// An empty URL list removes the Team server and its secret. A missing secret
/// keeps the stored one and is required only when none is stored.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamTurnSettingsUpdate {
    pub urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub secret: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Team {
    pub id: String,
    pub name: String,
    pub role: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub id: String,
    pub team_id: String,
    pub name: String,
    pub origin_id: String,
    pub local_machine_id: String,
    #[ts(type = "unknown")]
    pub capabilities: Value,
    pub online: bool,
    pub last_seen_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PeerActor {
    pub kind: String,
    pub user_id: String,
    pub device_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "unknown")]
    pub source_machine: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PeerTarget {
    pub id: String,
    pub origin_id: String,
    pub local_machine_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PeerAuthorization {
    pub peer_id: String,
    pub server_id: String,
    pub team_id: String,
    pub actor: PeerActor,
    pub target_machine: PeerTarget,
    pub transport: PeerTransport,
    pub purpose: String,
    pub actions: Vec<String>,
    pub issued_at: String,
    pub expires_at: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum PeerTransport {
    Webrtc,
    Local,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct IceServer {
    pub urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub credential: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RpcError {
    pub code: String,
    pub message: String,
    // Present only for a desktop encoder failure that can try another codec.
    // Older daemons omit it; callers treat absence as a terminal failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
}

/// The first message on either WebSocket authenticates that connection. Tokens
/// never enter a URL, resource payload, or application journal.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ControlMessage {
    Authenticate {
        token: String,
    },
    Ready {
        #[serde(rename = "serverId")]
        server_id: String,
        #[serde(rename = "machineId", skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        machine_id: Option<String>,
        #[serde(rename = "teamId", skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        team_id: Option<String>,
    },
    Request {
        id: String,
        method: String,
        #[ts(type = "unknown")]
        params: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        actor: Option<PeerActor>,
    },
    Response {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "unknown")]
        result: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        error: Option<RpcError>,
    },
    PeerEvent {
        #[serde(rename = "peerId")]
        peer_id: String,
        #[ts(type = "unknown")]
        event: Value,
    },
    PeerRevoked {
        #[serde(rename = "peerId")]
        peer_id: String,
        reason: String,
    },
    ReconcilePeers {
        peers: Vec<PeerAuthorization>,
    },
    CatalogChanged {
        #[serde(rename = "teamId")]
        team_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "sessionId", skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        session_id: Option<String>,
    },
    /// Only the live terminal list for this registration needs a new read.
    TerminalsChanged {
        #[serde(rename = "teamId")]
        team_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
    },
    MachinesChanged {
        #[serde(rename = "teamId")]
        team_id: String,
    },
    Presence {
        #[serde(rename = "teamId")]
        team_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        online: bool,
    },
    GithubPullRequestChanged {
        owner: String,
        repo: String,
        #[serde(rename = "headOwner")]
        head_owner: String,
        branch: String,
    },
    Ping,
    Pong,
}

/// Public RPC names. Only the server grants management access to a registration.
pub const MANAGEMENT_METHODS: &[&str] = &[
    "catalogList",
    "workspaceCreate",
    "workspaceUpdate",
    "workspaceDelete",
    "directoryList",
    "providerList",
    "providerCreate",
    "providerUpdate",
    "providerRemove",
    "providerTest",
    "providerProbe",
    "providerDiscoverWorkspaces",
    "providerDiscoverMcpServers",
    "providerInstall",
    "providerLogin",
    "providerUpgrade",
    "capabilities",
    "systemStatus",
    "terminalList",
    "terminalDial",
    "terminalHangup",
    "_deskfleet/session/create",
    "_deskfleet/session/list",
    "_deskfleet/session/fork",
    "_deskfleet/session/archive",
    "_deskfleet/session/restore",
    "_deskfleet/session/rename",
    "_deskfleet/session/yolo",
    "_deskfleet/session/read",
    "_deskfleet/session/unread",
    "_deskfleet/session/delete",
    "_deskfleet/session/configuration",
    "_deskfleet/session/configure",
    "_deskfleet/session/switch-agent",
    "_deskfleet/agent/configuration",
    "_deskfleet/agent/usage",
    "_deskfleet/command/get",
    "_deskfleet/git/branches",
    "_deskfleet/super-agent/summary",
    "scheduleList",
    "scheduleCreate",
    "scheduleUpdate",
    "scheduleDelete",
    "scheduleRun",
    "mcpServerList",
    "mcpServerCreate",
    "mcpServerUpdate",
    "mcpServerRemove",
    "mcpServerStatus",
    "androidEmulatorList",
    "androidEmulatorStart",
    "androidEmulatorStop",
    "androidEmulatorAction",
];

/// Bindings consumed by the browser and daemon. JSON resource payloads
/// deliberately remain opaque here; their feature owners validate those models.
pub fn typescript() -> String {
    let config = ts_rs::Config::default();
    let declarations = [
        User::decl(&config),
        SiteSettings::decl(&config),
        MarketingAttribution::decl(&config),
        TelemetryConsentUpdate::decl(&config),
        NetworkConfiguration::decl(&config),
        TurnSettings::decl(&config),
        CloudflareTurnSettings::decl(&config),
        CloudflareTurnSettingsUpdate::decl(&config),
        TeamTurnAvailability::decl(&config),
        TeamTurnSettings::decl(&config),
        TeamTurnSettingsUpdate::decl(&config),
        Team::decl(&config),
        Machine::decl(&config),
        PeerActor::decl(&config),
        PeerTarget::decl(&config),
        PeerTransport::decl(&config),
        PeerAuthorization::decl(&config),
        IceServer::decl(&config),
        RpcError::decl(&config),
        ControlMessage::decl(&config),
        RemoteMcpOperation::decl(&config),
        RemoteMcpRequest::decl(&config),
    ];
    let mut output = String::from(
        "// Generated by cargo run -p deskfleet-protocol --example export_types. Do not edit.\n",
    );
    for declaration in declarations {
        output.push_str("export ");
        output.push_str(&declaration);
        output.push('\n');
    }
    output.push_str("export const MANAGEMENT_METHODS = ");
    output.push_str(&serde_json::to_string(MANAGEMENT_METHODS).expect("serializable RPC names"));
    output.push_str(" as const\n");
    output
}

#[cfg(test)]
mod tests {
    #[test]
    fn generated_control_types_are_current() {
        assert_eq!(
            super::typescript(),
            include_str!("../../../packages/protocol/src/generated/central-control.ts"),
            "run cargo run -p deskfleet-protocol --example export_types"
        );
    }
}
