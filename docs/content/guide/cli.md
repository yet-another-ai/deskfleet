# CLI & configuration

You can configure DeskFleet using the `deskfleet-daemon` CLI, by editing JSON config files directly, or by committing repository-level overrides in `.deskfleet/config.json`.

## Configuration files

| Scope | Path | Notes |
| --- | --- | --- |
| **Host (standalone daemon)** | `~/.deskfleet/config.json` | Override the daemon directory with `DESKFLEET_DAEMON_DIRECTORY`. |
| **Host (Desktop app)** | `<userData>/daemon/config.json` | Managed by the Electron app's hosted daemon. |
| **Project override** | `<repo>/.deskfleet/config.json` | Discovered upward from the working directory (stopping at `.deskfleet/config.json` or `.git`). |

### Example host `config.json`

Host settings can be sparse—omitted keys fall back to their schema defaults:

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

Existing split files from older versions (`remote-agent-settings.json`, `worktree-preferences.json`, `worktree-settings.json`, `terminal-settings.json`) are still read transparently as a fallback and merged safely into `config.json` on the next write without deleting the originals. Team credentials and registration catalogs (`central.json`, `agent-providers.json`, `mcp-servers.json`) stay in their per-team registration directories.

## Project overrides (`.deskfleet/config.json`)

A repository can override safe worktree preferences in `<repo>/.deskfleet/config.json`:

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

Both the CLI and the running daemon (worktree branch naming, archive cleanup, protected-worktree artifact cleanup, and automatic background cleanup) merge these overrides on top of host settings.

When archiving a generated worktree that is kept because of local changes (`worktrees.cleanup.keepLocalChanges`), DeskFleet only deletes repository-relative paths explicitly listed in `worktrees.cleanup.removableArtifacts`. `.gitignore` is never treated as deletion consent, symlinks and uncommitted tracked changes are always skipped, and Directory Sessions are never touched.

To prevent a repository from escalating host privileges or weakening local-change protection, **only** keys marked `projectOverride: true` are allowed in `.deskfleet/config.json`. The following keys are always rejected in project configs:

- `remoteAgents.*`
- `worktrees.root`
- `worktrees.cleanup.keepLocalChanges`
- `terminal.defaultShell`
- Registration collections (`agentProviders`, `mcpServers`) and unknown keys

## Settings CLI

### Discover settings (`list`)

`settings list` prints the full declarative metadata for each setting—including `key`, `scope`, `kind`, `description`, `defaultValue`, `cliWritable`, `remoteWritable`, and `projectOverride`—without reading local files:

```sh
deskfleet-daemon settings list
deskfleet-daemon settings list worktrees.cleanup
deskfleet-daemon settings list agentProviders
```

### Read, update, and reset (`get`, `set`, `reset`)

Like `git config`, commands operate on the **current project** by default and target host-wide settings with `--global` (`-g`):

```sh
# Read effective settings (host + enclosing <repo>/.deskfleet/config.json)
deskfleet-daemon settings get
deskfleet-daemon settings get worktrees.branchNaming

# Edit or clear project overrides in <repo>/.deskfleet/config.json
deskfleet-daemon settings set worktrees.branchNaming session
deskfleet-daemon settings set worktrees.cleanup.removableArtifacts target,node_modules
deskfleet-daemon settings set worktrees.cleanup.removableArtifacts '["target","dist"]'
deskfleet-daemon settings reset worktrees.branchNaming

# Read, update, or reset host-wide settings in ~/.deskfleet/config.json
deskfleet-daemon settings get terminal.defaultShell --global
deskfleet-daemon settings set remoteAgents.allowPortForwarding true --global
deskfleet-daemon settings set worktrees.cleanup.inactiveDays 14 --global
deskfleet-daemon settings reset worktrees.cleanup --global
```

Attempting to `set` or `reset` a host-only key without `--global` fails with a reminder to pass `--global`.

### Remote registration settings (`agentProviders`, `mcpServers`)

> [!NOTE]
> Interactive CLI login is planned for a follow-up release. Today, remote registration commands are intended for scripts and automation that already hold a backend bearer token.

Managing Team+Machine registration collections requires **both** `--team-id` and `--machine-id`. Set `DESKFLEET_SERVER_URL` and `DESKFLEET_API_TOKEN` in the environment, and pipe complete JSON objects to stdin for `create` and `set`:

```sh
export DESKFLEET_SERVER_URL="https://backend.example"
export DESKFLEET_API_TOKEN="your-api-token"

deskfleet-daemon settings get agentProviders --team-id "$TEAM" --machine-id "$MACHINE"
deskfleet-daemon settings create agentProviders --team-id "$TEAM" --machine-id "$MACHINE" < provider.json
deskfleet-daemon settings set agentProviders "$ID" --team-id "$TEAM" --machine-id "$MACHINE" < changes.json
deskfleet-daemon settings remove mcpServers "$ID" --team-id "$TEAM" --machine-id "$MACHINE"
```

Outputs include only `{ "id", "name" }` summaries so environment variables, headers, and credentials are never echoed to stdout.

## Other `deskfleet-daemon` commands

```sh
deskfleet-daemon status
deskfleet-daemon prepare-enrollment --server-url https://backend.example --team-id "$TEAM"
deskfleet-daemon enroll --server-url https://backend.example < machine-credentials.json
deskfleet-daemon agent codex --check
```
