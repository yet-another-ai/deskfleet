# Pull Request Body Menu (Selective Decision Guide)

Treat this file as an **optional menu**—pick `## Summary` plus only the sections below that add genuine clarity for this specific PR. Skip any section that carries no new information for this diff, and skip prose or diagram sections when attached screenshots or screen recordings already communicate the change visually.

## Summary *(always include)*

State the user-visible problem or capability first, then the resulting behavior and why this approach fits, in plain self-contained language an ordinary user can follow.

- When the branch is stacked on an unmerged parent PR or branch, name that parent here and describe only this PR's own changes.

## Before / After *(or `## Visual evidence` — include when UI or visual output changes)*

Show identical scenarios, viewports, themes, and locales captured from the merge base (in a detached temporary worktree) and `HEAD`, uploaded via `gh pr create --attach` / `gh pr edit --attach` (plus a live interactive demo link when available).

When placing images or videos in the same Markdown table row, set matching widths on every column so comparisons align cleanly:

```markdown
<table>
<tr>
<th width="50%">Before</th>
<th width="50%">After</th>
</tr>
<tr>
<td width="50%">

<img width="100%" alt="Short description of before state" src="before-user-asset-url">

</td>
<td width="50%">

<img width="100%" alt="Short description of after state" src="after-user-asset-url">

</td>
</tr>
</table>
```

For wide desktop landscape `.mp4` recordings where a two-column row would feel cramped, place `### Before` and `### After` vertically with each GitHub attachment URL on its own blank-line-separated line at matching dimensions.

## Change map *(include only when reshaping responsibilities across multiple modules)*

When a PR moves ownership boundaries across several subsystems, summarize domain/module shifts (rather than listing raw filenames):

| Module | Before | After | Why |
| --- | --- | --- | --- |
| `<domain or module>` | `<previous responsibility>` | `<new responsibility>` | `<user or architectural effect>` |

## Architecture and behavior *(include only when non-visual flow or state transitions need a diagram)*

When cross-module data flow, async ordering, IPC/queues, or state transitions are faster to grasp as a diagram than in `## Summary` (and are not already self-evident from a UI recording), include a verified `mermaid` diagram—and check that GitHub renders it cleanly:

- **Cross-module ownership or pipeline**: `flowchart LR` or `flowchart TD`
- **Async ordering, retries, cancellation, or cleanup**: `sequenceDiagram` (or comparable `Before` / `After` flows when fixing a subtle ordering race, naming the exact changed edge below)
- **Lifecycle transitions**: `stateDiagram-v2`

Quote node labels that contain parentheses, brackets, or punctuation (`id["Label (detail)"]`), and keep labels plain text (no HTML tags).

## Boundaries and risks *(include only for non-obvious concurrency, auth, persistence, or migration invariants)*

When a PR guards subtle failure modes (race conditions, retries, idempotency, permission boundaries, transactions, or schema compatibility), map only the real invariants touched by this diff:

| Invariant or boundary | Failure mode | Protection | Evidence or unverified gap |
| --- | --- | --- | --- |
| `<required behavior>` | `<concrete race, timeout, or bad input>` | `<design or code guard>` | `<live probe, spec replay, or unverified gap>` |

## Verification *(include only checks outside CI and unverified gaps)*

Write **only** verification that GitHub Actions CI does not execute on the PR, plus any unverified runtime boundaries:

- Live E2E runs in isolated VMs, mobile simulators, physical devices, or real-daemon UI harnesses, and what they confirmed.
- Concrete unverified environments or hardware gaps (for example, physical biometric hardware or an OS not manually exercised).

Skip listing unit tests, typechecks, and linters that CI already runs; skip this entire section when CI covers everything and no runtime gap remains.

## Rollout and follow-up *(include only for migrations, feature flags, or explicit follow-up PRs)*

State migration ordering, feature flags, or separate follow-up tasks (such as replacing a tactical fix with a broader refactor), noting clearly that remaining follow-ups belong to separate tasks rather than blocking merge.
