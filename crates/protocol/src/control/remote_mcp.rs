//! Session-delegated cross-machine discovery and MCP execution.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RemoteMcpOperation {
    TeamObjective,
    SessionAsk,
    SessionReply,
    SessionWaits,
    SessionResult,
    Machines,
    Machine,
    ProviderConfiguration,
    Sessions,
    Session,
    History,
    SessionCreate,
    SessionSend,
    SessionCancel,
    SessionStop,
    SessionArchive,
    SessionRestore,
    SessionFork,
    SessionDelete,
    SessionAnswer,
    WorkspaceCreate,
    WorkspaceUpdate,
    WorkspaceDelete,
    GitBranches,
    GitStatus,
    GitDiff,
    FileList,
    FileReadText,
    Schedules,
    ScheduleCreate,
    ScheduleUpdate,
    ScheduleDelete,
    ScheduleRun,
    ProviderProbe,
    AgentUsage,
    McpServers,
    McpTools,
    McpCall,
    FilesRead,
    FilesWrite,
    FilePeer,
    PortForward,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteMcpRequest {
    pub user_id: String,
    pub device_id: String,
    pub session_id: String,
    pub operation: RemoteMcpOperation,
    #[ts(optional)]
    pub machine_id: Option<String>,
    #[ts(type = "Record<string, unknown>")]
    pub arguments: Value,
}

#[cfg(test)]
mod tests {
    use super::RemoteMcpOperation;
    use serde_json::json;

    #[test]
    fn workspace_create_operation_round_trips_camel_case() {
        assert_eq!(
            serde_json::to_value(RemoteMcpOperation::WorkspaceCreate).unwrap(),
            json!("workspaceCreate")
        );
        assert_eq!(
            serde_json::from_value::<RemoteMcpOperation>(json!("workspaceCreate")).unwrap(),
            RemoteMcpOperation::WorkspaceCreate
        );
        assert_eq!(
            serde_json::to_value(RemoteMcpOperation::ProviderConfiguration).unwrap(),
            json!("providerConfiguration")
        );
        assert_eq!(
            serde_json::from_value::<RemoteMcpOperation>(json!("providerConfiguration")).unwrap(),
            RemoteMcpOperation::ProviderConfiguration
        );
        assert_eq!(
            serde_json::to_value(RemoteMcpOperation::FilePeer).unwrap(),
            json!("filePeer")
        );
        assert_eq!(
            serde_json::from_value::<RemoteMcpOperation>(json!("filePeer")).unwrap(),
            RemoteMcpOperation::FilePeer
        );
    }
}
