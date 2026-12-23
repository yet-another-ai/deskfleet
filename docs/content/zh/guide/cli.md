# CLI 与配置

你可以通过 `deskfleet-daemon` CLI 管理 DeskFleet 设置，也可以直接编辑 JSON 配置文件，或在代码仓库中使用 `.deskfleet/config.json` 覆盖项目级配置。

## 配置文件位置

| 作用域 | 路径 | 说明 |
| --- | --- | --- |
| **宿主机（独立 daemon）** | `~/.deskfleet/config.json` | 可通过 `DESKFLEET_DAEMON_DIRECTORY` 覆盖 daemon 目录。 |
| **宿主机（桌面应用）** | `<userData>/daemon/config.json` | 由 Electron 主进程托管的本地 daemon 使用。 |
| **项目覆盖** | `<repo>/.deskfleet/config.json` | 从当前工作目录向上查找（遇到 `.deskfleet/config.json` 或 `.git` 停止）。 |

### 宿主机 `config.json` 示例

配置文件支持稀疏书写，未写明的项自动使用默认值：

```json
{
  "remoteAgents": {
    "allowPortForwarding": true
  },
  "worktrees": {
    "branchNaming": "semantic",
    "cleanup": {
      "archived": true,
      "inactiveDays": 14,
      "keepLocalChanges": "uncommitted"
    }
  },
  "terminal": {
    "defaultShell": "/bin/zsh"
  }
}
```

旧版本分散存储的文件（`remote-agent-settings.json`、`worktree-preferences.json`、`worktree-settings.json`、`terminal-settings.json`）在读取时仍会透明兼容，并在下一次写入时安全合并到 `config.json`，不会删除旧文件。团队凭证与注册目录（`central.json`、`agent-providers.json`、`mcp-servers.json`）继续保留在各自的团队注册目录中，保持 Team+Machine 隔离。

## 项目级覆盖（`.deskfleet/config.json`）

仓库可以在 `<repo>/.deskfleet/config.json` 中覆盖安全的工作树偏好：

```json
{
  "worktrees": {
    "branchNaming": "session",
    "cleanup": {
      "archived": true,
      "inactiveDays": 7,
      "removableArtifacts": ["target", "node_modules", "dist"]
    }
  }
}
```

CLI 与运行中的 daemon（分支命名、归档清理、受保护工作树产物清理、后台自动清理）都会自动读取并合并项目覆盖。

当归档的生成工作树因本地改动保护（`worktrees.cleanup.keepLocalChanges`）而保留时，DeskFleet 只会清理在 `worktrees.cleanup.removableArtifacts` 中显式声明的仓库内相对路径。绝不会将 `.gitignore` 视为删除授权，会自动跳过符号链接与存在未提交 tracked 改动的路径，且永远不会触碰目录会话（Directory Session）的源码目录。

为防止不信任的仓库提升宿主机权限或削弱本地改动保护，`.deskfleet/config.json` **仅允许**声明了 `projectOverride: true` 的键。以下配置在项目文件中一律被拒绝：

- `remoteAgents.*`
- `worktrees.root`
- `worktrees.cleanup.keepLocalChanges`
- `terminal.defaultShell`
- 注册级集合（`agentProviders`、`mcpServers`）及未知键

## Settings CLI

### 查看配置目录（`list`）

`settings list` 会直接输出每个配置项的完整声明元数据——包括 `key`、`scope`、`kind`、`description`、`defaultValue`、`cliWritable`、`remoteWritable` 和 `projectOverride`，不会读取本地配置值：

```sh
deskfleet-daemon settings list
deskfleet-daemon settings list worktrees.cleanup
deskfleet-daemon settings list agentProviders
```

### 读取、修改与重置（`get`、`set`、`reset`）

参考 `git config` 习惯，命令默认作用于**当前项目**，加 `--global`（`-g`）则操作宿主机全局配置：

```sh
# 读取当前生效配置（宿主机 + 所在仓库的 .deskfleet/config.json 覆盖）
deskfleet-daemon settings get
deskfleet-daemon settings get worktrees.branchNaming

# 修改或清除 <repo>/.deskfleet/config.json 中的项目覆盖
deskfleet-daemon settings set worktrees.branchNaming session
deskfleet-daemon settings set worktrees.cleanup.removableArtifacts target,node_modules
deskfleet-daemon settings set worktrees.cleanup.removableArtifacts '["target","dist"]'
deskfleet-daemon settings reset worktrees.branchNaming

# 读取、修改或重置 ~/.deskfleet/config.json 中的宿主机全局配置
deskfleet-daemon settings get terminal.defaultShell --global
deskfleet-daemon settings set remoteAgents.allowPortForwarding true --global
deskfleet-daemon settings set worktrees.cleanup.inactiveDays 14 --global
deskfleet-daemon settings reset worktrees.cleanup --global
```

如果不带 `--global` 修改或重置仅限宿主机全局的键，CLI 会拒绝并提示加上 `--global`。

### 远程注册配置（`agentProviders`、`mcpServers`）

> [!NOTE]
> 交互式 CLI 登录（`login`）计划在后续版本提供。当前远程注册管理命令主要面向已持有后端 Bearer Token 的脚本与自动化场景。

管理 Team+Machine 作用域的 Agent 提供商与 MCP 服务器配置时，必须**同时**传入 `--team-id` 和 `--machine-id`，在环境变量中提供 `DESKFLEET_SERVER_URL` 与 `DESKFLEET_API_TOKEN`，并通过标准输入向 `create` / `set` 传入完整 JSON 对象：

```sh
export DESKFLEET_SERVER_URL="https://backend.example"
export DESKFLEET_API_TOKEN="your-api-token"

deskfleet-daemon settings get agentProviders --team-id "$TEAM" --machine-id "$MACHINE"
deskfleet-daemon settings create agentProviders --team-id "$TEAM" --machine-id "$MACHINE" < provider.json
deskfleet-daemon settings set agentProviders "$ID" --team-id "$TEAM" --machine-id "$MACHINE" < changes.json
deskfleet-daemon settings remove mcpServers "$ID" --team-id "$TEAM" --machine-id "$MACHINE"
```

命令仅输出 `{ "id", "name" }` 摘要，不会回显环境变量、请求头或密钥。

## 其他常用 `deskfleet-daemon` 命令

```sh
deskfleet-daemon status
deskfleet-daemon prepare-enrollment --server-url https://backend.example --team-id "$TEAM"
deskfleet-daemon enroll --server-url https://backend.example < machine-credentials.json
deskfleet-daemon agent codex --check
```
