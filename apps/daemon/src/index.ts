export { startDaemon } from "./daemon.ts"
export type { HostedRunningSession } from "./machine/runtime.ts"
export { DaemonClient } from "./control/client.ts"

export { daemonControlDirectory, daemonDiscoveryPath, readDaemonDiscovery } from "./control/discovery.ts"
export type { ControlMethod, ControlMethods, DaemonDiscovery, DaemonEvent, LocalDaemonInfo } from "@deskfleet/protocol/control"
export type { AgentChoice, AgentConfigOption, AgentConfiguration, AgentConfigurationParams, AgentConfigurationSelection } from "@deskfleet/protocol/agent-configuration"
export type { CentralStatus, MachineEnrollment, PeerAuthorization } from "@deskfleet/protocol/central"
