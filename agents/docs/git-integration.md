# Session Git Integration

Session Git inspection and Source Control RPCs run in the local machine daemon,
scoped to the Session's provisioned Worktree directories in the registration
catalog. Callers select checkouts by repository ID rather than passing raw
filesystem paths.

## RPC surface

| Method | Scope and behavior |
| --- | --- |
| `_deskfleet/git/branches`, `_deskfleet/git/prepare` | Inspect branches or prepare a Workspace's ordered directories before creating a Session |
| `_deskfleet/git/status` | Report resolved Git checkouts, branch/HEAD, upstream ahead/behind counts, active multi-step operation state, `workspaceTrusted`, per-repository `hooksTrusted`, and staged/unstaged/untracked changes |
| `_deskfleet/git/diff` | Read one file's unified patch (and optional `oldContent`/`newContent` context); unmerged conflict entries compare the working tree against `HEAD` as a 2-way diff |
| `_deskfleet/git/stage`, `_deskfleet/git/unstage` | Stage or unstage explicit paths or all changes inside the per-repository serialized write queue |
| `_deskfleet/git/commit`, `_deskfleet/git/push` | Commit staged changes or push the checked-out branch under the Session's resolved Git trust policy |
| `_deskfleet/git/fetch`, `_deskfleet/git/pull` | Fetch remote refs with `--prune`, or run a two-step fetch + `git merge --ff-only --no-overwrite-ignore` against the branch's upstream tracking ref with hooks disabled |
| `_deskfleet/git/discard` | Revert unstaged tracked edits (`git restore --worktree` or `git rm --cached` + single-entry `unlink` for intent-to-add files) or unlink a single confirmed untracked file/symlink after verifying no symlink parent or nested repository traversal |
| `_deskfleet/git/abort` | Abort an active `merge`, `rebase`, `cherry-pick`, or `revert` (`git <op> --abort`) with hooks disabled |
| `_deskfleet/git/log`, `_deskfleet/git/commit-detail`, `_deskfleet/git/commit-diff` | Read commit graph nodes, commit metadata and changed files, or one commit file's patch |

## Checkout fencing, confirmation safety, and conflict guards

- Source Control captures `expectedCheckout` (`{ branch, head }`) and the
  panel's selection epoch when initiating any write or opening a destructive
  confirmation dialog (**Discard** or **Abort**).
- Commit and its implicit **Stage All** also pin `operationState`. A merge
  can start or finish without moving HEAD. Recheck the operation after trust
  confirmation and inside the write queue. If files became staged while the
  dialog was open, require a new review before staging everything. A resolved
  merge commits the staged resolution without automatically adding other edits.
- **Commit & Push** pins the push to the returned commit ID. If Git cannot
  read the ID after a successful commit, the daemon returns a null `oid`.
  The panel clears the submitted draft and asks the user to review the
  local commit before pushing manually.
- If trust is revoked after commit, the pending push owns the next trust
  prompt, even during the previous prompt's exit animation. Approving it
  retries only the push with the same branch and commit ID.
- Switching repositories, Sessions, or branches invalidates pending dialogs so
  confirming a stale dialog cannot mutate a different checkout.
- Every daemon write operation runs inside a per-repository queue and rechecks
  `expectedCheckout` before mutating the repository (and again between the
  `fetch` and `merge --ff-only` steps of `pull`).
- Fast-forward `pull` refuses detached `HEAD`, active multi-step operations,
  missing upstream tracking branches (including local-only `branch.<name>.remote = "."`),
  and diverged histories without starting a conflicted merge.
- When unmerged index entries (`git ls-files -u`) exist, both bulk staging
  (`stage` with `all: true`, used by **Stage All & Commit**) and `commit`
  reject with `GIT_CONFLICTS_UNRESOLVED`. Single-file `stage` (`paths: [...]`)
  remains available so users can stage resolved files individually.
- Source Control isolates conflicted entries into a dedicated **Merge
  Conflicts** group without a section-wide stage button and disables commit
  submission until zero conflicted files remain.

## Workspace and directory-session Git trust

Local Git hooks (`pre-commit`, `commit-msg`, `pre-push`, etc.) and diff/textconv
drivers execute arbitrary code from repository metadata. Every Git read command
(`diff`, `show`, `log`) forces `--no-ext-diff --no-textconv`, and
`DaemonCatalog.resolveSessionGitTrust(sessionId, targetDirectory)` evaluates hook
and project-config trust per Git checkout root (`resolveCheckoutRoot`):

1. **Untrusted Workspace-owned Sessions (`worktree.workspaceId` set, `trusted: false`)**:
   `GitStatusSnapshot.workspaceTrusted` is `false` and `commit` / `push` reject
   with `GIT_WORKSPACE_UNTRUSTED` so the client can prompt the user to trust the
   Workspace.
2. **Checkout-root matching for trusted Workspaces and directory Sessions**:
   - Once a Session's owning Workspace is `trusted: true`,
     `GitStatusSnapshot.workspaceTrusted` stays `true` (so mixed sessions with
     non-Git folders or external `cwd`s never re-prompt to trust an already
     trusted Workspace), while each repository reports its own `hooksTrusted`.
   - A target repository receives `hooksTrusted: true` (`allowHooks: true`)
     only when its canonical `resolveCheckoutRoot` equals a generated Session
     worktree of its trusted owning Workspace or the checkout root of a
     `trusted: true` Workspace's configured main directories on the same
     registration.
   - Subdirectories inside a trusted checkout share the same checkout root and
     inherit trust, whereas nested third-party Git repositories inside a trusted
     folder and external `cwd` checkouts prepended onto a directory Session do
     not match and run with `allowWrite: true, allowHooks: false` (`hooksTrusted: false`,
     committing and pushing safely with local hooks disabled).
