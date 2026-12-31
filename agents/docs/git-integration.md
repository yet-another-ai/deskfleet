# Session Git Integration

Session Git inspection and Source Control RPCs run in the local machine daemon,
scoped to the Session's provisioned Worktree directories in the registration
catalog. Callers select checkouts by repository ID rather than passing raw
filesystem paths.

## RPC surface

| Method | Scope and behavior |
| --- | --- |
| `_deskfleet/git/branches`, `_deskfleet/git/prepare` | Inspect branches or prepare a Workspace's ordered directories before creating a Session |
| `_deskfleet/git/status` | Report resolved Git checkouts, branch/HEAD, upstream ahead/behind counts, active multi-step operation state, `workspaceTrusted`, and staged/unstaged/untracked changes |
| `_deskfleet/git/diff` | Read one file's unified patch (and optional `oldContent`/`newContent` context) |
| `_deskfleet/git/stage`, `_deskfleet/git/unstage` | Stage or unstage explicit paths or all changes inside the per-repository serialized write queue |
| `_deskfleet/git/commit`, `_deskfleet/git/push` | Commit staged changes or push the checked-out branch when the owning Workspace is trusted |
| `_deskfleet/git/fetch`, `_deskfleet/git/pull` | Fetch remote refs with `--prune`, or run a two-step fetch + `git merge --ff-only --no-overwrite-ignore` against the branch's upstream tracking ref with hooks disabled |
| `_deskfleet/git/discard` | Revert unstaged tracked edits (`git restore --worktree` or `git rm --cached` + single-entry `unlink` for intent-to-add files) or unlink a single confirmed untracked file/symlink after verifying no symlink parent or nested repository traversal |
| `_deskfleet/git/abort` | Abort an active `merge`, `rebase`, `cherry-pick`, or `revert` (`git <op> --abort`) with hooks disabled |
| `_deskfleet/git/log`, `_deskfleet/git/commit-detail`, `_deskfleet/git/commit-diff` | Read commit graph nodes, commit metadata and changed files, or one commit file's patch |

## Checkout fencing and confirmation safety

- Source Control captures `expectedCheckout` (`{ branch, head }`) and the
  panel's selection epoch when initiating any write or opening a destructive
  confirmation dialog (**Discard** or **Abort**).
- Switching repositories, Sessions, or branches invalidates pending dialogs so
  confirming a stale dialog cannot mutate a different checkout.
- Every daemon write operation runs inside a per-repository queue and rechecks
  `expectedCheckout` before mutating the repository (and again between the
  `fetch` and `merge --ff-only` steps of `pull`).
- Fast-forward `pull` refuses detached `HEAD`, active multi-step operations,
  missing upstream tracking branches (including local-only `branch.<name>.remote = "."`),
  and diverged histories without starting a conflicted merge.
