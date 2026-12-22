# Agents and collaboration

DeskFleet lets your team run existing CLI coding agents on enrolled machines, collaborate inside the same live sessions, manage Git worktrees and disk usage, step in through terminals, file transfers, and remote desktops, and automate recurring work.

## Configure your preferred agents

DeskFleet connects to **Codex CLI**, **Claude Code**, **Cursor CLI**, **Grok CLI**, **Grok (Unified)**, **Pi Coding Agent**, **Oh My Pi**, **CodeBuddy Code**, **DeepSeek Harness**, **Antigravity**, and any other [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) executable. Configure them on each machine that will execute tasks under **Settings → Agents**.

### Installation and status checks

When you add an agent provider, DeskFleet probes the selected machine and reports its state:

- **Ready**: The CLI is installed and authenticated.
- **Not signed in**: The CLI is installed but requires authentication.
- **Not installed**: The CLI was not found on the machine.
- **Installed**: The executable is present, but the CLI does not expose a non-interactive sign-in check (this does not mean you are signed out).

If a built-in CLI is missing, click **Install** to run its official installer on the target machine; for an existing CLI, click **Reinstall** to update or repair it. The dialog streams the installer output and populates the executable path automatically when finished. Open **Advanced** to specify a custom executable path or inject environment variables.

### Authentication and connection testing

- **Log in**: Opens an interactive login terminal on the target machine so you can follow the provider's OAuth link or prompts. For **Pi Coding Agent** and **Oh My Pi**, enter `/login` in the terminal interface, complete authentication, and enter `/quit` to return to setup.
- **Test connection**: Verifies the current executable and credentials without starting a new login flow. If a check fails, click **Details** to inspect the full CLI output.

Each new session selects one configured provider. Available models, reasoning controls, in-flight steering, and session resumption depend on that provider's ACP capabilities.

For **Grok (Unified)**, **Log in** runs the official `grok login --device-auth`
flow. Open the printed Cursor sign-in URL and finish the prompts there. Grok
Build 2.x does not accept non-interactive ACP authentication, so DeskFleet uses
the CLI's cached sign-in; until you complete this login, session tests report
that authentication is required.

For **CodeBuddy Code**, choose its built-in template and use **Install** for the
official standalone CLI; Node.js/npm is not required. Use **Log in** or set
`CODEBUDDY_API_KEY` under **Advanced**. Turn on **Use China edition** for China
accounts; leave it off for the international
edition. DeskFleet applies the edition to login and session connections
automatically. Then use **Test connection** to check session creation.
In the login terminal, follow CodeBuddy's startup prompts or enter `/login`,
then `/exit` to return to setup.

For **DeepSeek Harness** on a standalone machine, install Harness on that
machine. On macOS or Windows, use the
[official desktop installer](https://www.deepseek.com/en/download/).
On Linux, install Node.js 24.9 or newer and run
`npm install -g @deepseek-ai/dsh@0.2.2-rc.5`. If DeskFleet cannot find the CLI, set its
absolute path in **Advanced**. Set `DEEPSEEK_API_KEY` there for API-key
authentication and use **Test connection** to check session creation.
Automatically detected installations use a Harness home for the current Team
registration. Manage an external account through the CLI's ACP profile.

For **Antigravity**, choose its built-in template and use **Install** for the
official CLI (`agy`). Use **Log in** to run `agy acp --login` for interactive
sign-in (or run `agy login` on the target machine), then use **Test connection**
to verify session creation.

### Import existing project directories

After adding **Codex** or **Claude Code**, you can select their recorded project
directories to create DeskFleet Workspaces. Each selected directory becomes one
Workspace on the same machine and in the current Team. Existing Workspace
directories are marked as already added; missing directories are omitted.

You can skip this step or reopen **Import Workspaces** from the agent's menu.
DeskFleet uses the agent's configured environment, including custom `CODEX_HOME`
or `CLAUDE_CONFIG_DIR` locations. Import registers existing directories without
moving files or copying credentials, MCP settings, rules, or conversation history.

## Share a session with your team

Authorized teammates can open and operate the same session concurrently from the desktop app or Web client:

- **Shared backlog & author attribution**: Every message records the teammate who sent it. Prompts submitted while the agent is busy are added to a shared queue and executed in order.
- **Steer now**: When the provider supports steering, click **Steer now** on a queued message to redirect the active turn immediately. To steer on send by default, set **Send while running** to **Steer now** in **Settings → Preferences → Input**.
- **Shared permissions**: Tool approval requests and agent questions appear for everyone viewing the session. Once any teammate answers a request, the resolution updates across all connected clients.

## Choose where work happens

A **Workspace** binds one or more ordered existing directories on an enrolled machine, with the first directory as the default working directory. When starting a session, choose how files are checked out:

| Mode | Behavior | Best for |
| --- | --- | --- |
| **New worktree** | Creates separate Git worktrees branched from each repository's committed `HEAD`. Uncommitted changes in the main directories are not copied. | Running multiple agent sessions in parallel without file collisions. |
| **Working directory** | Operates directly inside the workspace's existing directories, including uncommitted and untracked files. | Quick edits, non-Git directories, or continuing in-place local work. |

> [!NOTE]
> Worktrees isolate Git working copies on disk; they do not sandbox an agent's OS user permissions or machine access.

## Archive and restore sessions

Leaving a page or closing a desktop window never interrupts a running agent while its machine and daemon remain online. If a machine goes offline, synchronized conversation and tool history remain readable from the central server.

- **Archive**: Stops the session's active processes and removes its generated Git worktrees (including uncommitted changes and untracked files inside those generated worktrees) to reclaim disk space. **Commit any work you want to keep before archiving.** The conversation, queued prompts, and terminal transcripts remain available. Archiving a session that uses **Working directory** never deletes or modifies your source directories.
- **Restore**: Recreates generated worktrees at their last committed `HEAD`s and makes the session active again. Sending a new message starts or resumes the agent provider as supported.

## Step in: Changes, terminals, files, and desktop

Alongside the conversation, DeskFleet gives you direct WebRTC access to the machine's working environment:

- **Changes panel**: Inspect live staged and unstaged file diffs in the session's repositories as the agent edits code.
- **Session & machine terminals**: Open persistent native PTY shells in the session's worktree, workspace, or machine. Terminals support WebGL rendering, buffer search (`Ctrl/Cmd+F`), color themes (DeskFleet, Dracula, One Dark, Nord, Solarized Light, Catppuccin Latte / Frappé / Macchiato / Mocha) with optional separate light/dark presets, and ANSI/HTML export. Closing a client window does not terminate the underlying shell.
- **File transfers (`Remote control → Files`)**: Use the two-pane file browser to upload, download, and manage files directly between your local computer and any enrolled machine over WebRTC, with confirmation before replacing existing files.
- **Remote desktop (`Remote control → Desktop`)**: Connect to the machine's desktop stream to handle browser sign-ins, visual inspection, or GUI tools, then hand control back to your agent.

## Cross-machine MCP tools and scheduled tasks

### Built-in and custom MCP servers

DeskFleet automatically injects the built-in `@deskfleet/mcp` stdio server into every managed ACP session with a revocable, workspace-scoped credential. Through these MCP tools, an agent can inspect workspace context, list providers, read session history across machines, and manage scheduled tasks—every call is authorized against the delegating user's current team access.

You can also configure additional **stdio**, **HTTP**, or **SSE** MCP servers for a machine under **Settings → MCP Servers**. Their commands, environment variables, and headers are stored locally on that machine outside synchronized history.

### Hand off files and services between agents

An agent on a team machine can upload or download a file or folder with
`deskfleet_remote_file_upload` and `deskfleet_remote_file_download`.
A coordinator can also call `deskfleet_remote_file_copy` to copy output from
a build machine to a test machine. The source needs read or operate access
and the destination needs operate access. Give the next agent the returned
`destinationPath`, which includes any rename. File chunks pass through the
coordinator and the DeskFleet server.

To test a service on a different machine, enable **Allow Agents on other
machines to forward ports on this computer** on the service host. This
allows access to any loopback TCP service on that machine. The agent calls
`deskfleet_remote_port_forward` with the machine ID and target port. It can
then connect to `127.0.0.1` at the returned local port on its own machine.
List forwards with `deskfleet_remote_port_forwards` and close one by ID
with `deskfleet_remote_port_forward_stop`. Each forward requires a live
login and ends with the agent's MCP connection or after at most one hour.

### Scheduled tasks

Scheduled tasks automate recurring agent prompts on a specific Machine and Workspace:

- **Triggers**: Run manually, on a fixed minute interval, daily, or on selected weekdays using an explicit IANA time zone and `HH:mm` wall time.
- **Targets**: Start a fresh session (with a chosen provider, model, and worktree/directory mode) or append a prompt to an existing session.
- **Safe execution**: The daemon skips overlapping occurrences if an earlier run from the same task is still active, never auto-approves tool permissions, and retains the 50 most recent run records with status and session links.
