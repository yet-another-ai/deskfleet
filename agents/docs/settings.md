# Settings and CLI

DeskFleet separates host-wide daemon settings, project-level repository
overrides, Team+Machine registration resources, and client/desktop UI
preferences while keeping declarative Zod schemas as the single source of truth.

## Schema single source of truth

- `@deskfleet/protocol/host-settings` owns `hostSettingsSchema` and derives
  `HOST_SETTING_DEFINITIONS`, `HOST_SETTING_BY_KEY`, `HOST_SETTINGS_SECTION_KEYS`,
  `PROJECT_OVERRIDE_SETTING_KEYS`, validation, patching, CLI parsing, and
  project-override merging directly from Zod.
- `@deskfleet/protocol/settings-catalog` aggregates all four scopes (`host`,
  `registration`, `desktop`, `client`) from Zod schemas—reusing
  `hostSettingsSchema` and exporting `notificationSettingsSchema` and
  `appearanceSettingsSchema` for `@deskfleet/client` to consume directly.
- Each catalog entry carries `key`, `scope`, `kind`, `description`,
  `defaultValue`, `cliWritable`, `remoteWritable`, and `projectOverride`
  (plus `options`, `min`, `max`, `actions`, or `catalogOnly` where applicable).
  Catalog metadata documents capabilities and never grants permissions.

## Storage layout and migration

Host settings live in a single unified file:

- Standalone daemon: `~/.deskfleet/config.json` (or
  `$DESKFLEET_DAEMON_DIRECTORY/config.json`)
- Electron-hosted daemon: `<userData>/daemon/config.json`

Legacy split files (`remote-agent-settings.json`, `worktree-preferences.json`,
`worktree-settings.json`, `terminal-settings.json`) are read transparently as
fallbacks for any section omitted from `config.json`. The next write atomically
persists the merged configuration to `config.json` (mode `0600`) without
deleting the original legacy files. Malformed JSON or unrecognized keys fail
closed instead of falling back to defaults.

Registration-scoped credentials and catalogs (`central.json`,
`machine-identity.json`, `catalog.db`, `agent-providers.json`,
`mcp-servers.json`, `scheduled-tasks.json`) remain isolated in their
`<daemon directory>/machine/` or `machines/<uuid>/` directories and are never
merged into `config.json`.

## Project overrides and privilege boundaries

Repositories may provide `<repo>/.deskfleet/config.json` to override settings
explicitly marked `projectOverride: true`:

- Allowed: `worktrees.branchNaming`, `worktrees.cleanup.archived`,
  `worktrees.cleanup.merged`, `worktrees.cleanup.inactive`,
  `worktrees.cleanup.inactiveDays`, `worktrees.cleanup.settled`,
  `worktrees.cleanup.settledDays`, `worktrees.cleanup.unchanged`,
  `worktrees.cleanup.removableArtifacts`.
- Rejected: `remoteAgents.*`, `worktrees.root`, `terminal.defaultShell`,
  `worktrees.cleanup.keepLocalChanges`, unknown keys, and any registration
  collection.

When reading or writing project configs, `apps/daemon/src/machine/host-settings.ts`:

1. Walks upward from the working directory to locate the enclosing repository
   (`.deskfleet/config.json` or `.git`).
2. Resolves `realpath` on `.deskfleet` and `config.json` to block symlink
   escapes outside the repository root.
3. Validates every key against the `projectOverride` allowlist both on parse
   and on merge (`mergeHostAndProjectSettings`).

## Daemon runtime integration

The daemon resolves effective worktree preferences per Session directory:

- `DaemonCatalog.getWorktreePreferences(projectDirectory?)` and
  `DaemonCatalog.sessionWorktreePreferences(sessionId)` merge host settings with
  the Session worktree's project overrides.
- `AgentRuntime` uses the merged `branchNaming` preference when preparing
  generated worktree branches.
- `DaemonCatalog.archiveSessionWorktree`, `WorktreeCleanup`, and
  `SessionTransitions` evaluate each Session against its merged cleanup
  preferences while preserving host-enforced `keepLocalChanges` protection.
  When an archived generated worktree is retained because of local changes,
  `ManagedSessionWorktrees.cleanupRemovableArtifacts` removes only explicitly
  authorized `worktrees.cleanup.removableArtifacts` paths after validating
  every path segment with `lstat`/`realpath` and confirming no uncommitted
  tracked changes overlap the target. `.gitignore` is never treated as deletion
  consent, and Directory Sessions are never modified.

## Settings CLI

`apps/daemon/src/machine/settings-cli.ts` implements `deskfleet-daemon settings`:

- `list [key-or-section]` prints full catalog metadata without reading local
  files.
- `get [key] [--global]` returns effective settings (host + enclosing project
  overrides) by default, or host-only settings with `--global` (`-g`).
- `set <key> <value> [--global]` and `reset <key> [--global]` edit
  `<repo>/.deskfleet/config.json` by default and require `--global` for
  host-only keys. For `string-list` keys such as
  `worktrees.cleanup.removableArtifacts`, `<value>` accepts either a JSON
  string array (`'["target","node_modules"]'`) or a comma-separated list
  (`target,node_modules`).
- `<get|create|set|remove> <agentProviders|mcpServers> [id] --team-id ID --machine-id ID`
  calls the authenticated central management RPC
  (`/api/teams/<team>/machines/<machine>/rpc`) using CLI credentials saved by
  `deskfleet-daemon login` in `<daemon directory>/cli-auth.json` (mode `0600`,
  never merged into `config.json`), with `DESKFLEET_SERVER_URL` and
  `DESKFLEET_API_TOKEN` supported as optional environment overrides for CI and
  scripts. It requires both `--team-id` and `--machine-id`, rejects `--global`,
  reads JSON objects from stdin (up to 1 MiB), and prints only `{ id, name }`
  summaries so secrets are never echoed. `deskfleet-daemon logout` revokes the
  remote session when reachable and removes `cli-auth.json` idempotently.
