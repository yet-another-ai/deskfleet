---
name: pr
description: Prepare, create, and cold-review concise, self-contained Draft pull requests with gh --attach media, repository-conformant titles, selective high-signal evidence sections, non-CI-only verification, matching table media widths, and verified Mermaid rendering. Use when opening, updating, or reviewing a GitHub PR.
---

# Concise Pull Request With Selective Evidence

Create a concise, self-contained **Draft PR** (`gh pr create --draft`) from the exact commits intended for publication, written in plain language that an ordinary user can understand without reading chat history or source code.

## Repository Rules First

Repository instructions take priority over this skill. Before composing the PR:

1. Read `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, and `.github/pull_request_template.md` when present.
2. Inspect `git log --oneline -n 20` on the target base branch to match the repository's PR title format, scope names, branch format, and required checks—many repositories establish Conventional Commits (`type(scope): lowercase summary` or `type: lowercase summary`) through `main` commit history.
3. If the repository provides its own screenshot, recording, or check harnesses (or `$e2e-acceptance` / `$screen-recording` applies), use them.

## Mode 1: Authoring or Updating a PR

### Workflow

1. **Verify exact `base...head` scope**: Compute `git merge-base <base> HEAD` and inspect `merge-base...HEAD`. When the branch is stacked on an unmerged parent PR or branch, name that parent in `## Summary` and describe only this PR's own changes.
2. **Trace real boundaries**: Map changed files to their entry points, callers, state owners, persistence, and external boundaries, and run focused checks matching the changed surfaces.
3. **Capture visual evidence when UI or visual output changes**: Capture identical scenarios, viewports, themes, and locales on the merge base (using a detached temporary worktree so active checkouts stay untouched) and on `HEAD`. Inspect every capture before uploading.
4. **Select only high-signal sections from [the PR body menu](references/pr-body.md)**:
   - Skip any section from the template menu that adds little or no information for this PR.
   - Skip prose or diagram sections for behaviors that are best understood visually when your attached screenshots or recordings already show them clearly.
5. **Match the repository's title format** (`<= ~70` characters):
   - Preserve `type(scope): lowercase summary` (with the repository's existing scope vocabulary, e.g. `feat(daemon,desktop): add shutdown CLI with session auto-continue`) or `type: lowercase summary` in Conventional Commits repositories; use plain sentence case where `main` history uses sentence case.
   - State the user-visible outcome in plain words, connect two-item pairs with `and` (`across desktop and mobile`) and 3+ items with commas, and keep the core domain noun (`forwards`, `sessions`).
6. **Sign and publish**:
   - Follow `$baton` when hardware/SSH commit signing is configured (using `--no-gpg-sign` with a brief note only on permitted timeout/offline fallback, while always honoring human denials).
   - When an issue splits across sibling PRs, use `Relates to #N` on intermediate PRs, `Fixes #N` on the final PR, and cross-link siblings.
   - Create a **Draft PR** via `gh` CLI with `--attach`:
     - Images accept `#alt`: `gh pr create --draft --attach './shot.png#Short description'`
     - Videos (`.mp4`) take a bare file path: `gh pr create --draft --attach './clip.mp4'` (`gh` supports `#alt` exclusively on images)
7. **Verify rendered output on GitHub**:
   - Open/read back the created PR to confirm the title, `base...head`, tables, uploaded media URLs, and **every `mermaid` diagram actually render cleanly** (valid Mermaid diagram type, quoted labels for text containing parentheses or brackets like `id["Label (detail)"]`, and clean formatting). Remove temporary worktrees after upload succeeds.

### Key Writing & Formatting Rules

- **Plain, self-contained language**: Write for a normal user or cold maintainer—explain what went wrong or what capability changed and why, in English by default for public/English repositories.
- **Selective sections (menu, not checklist)**:
  - Always include **`## Summary`**.
  - Include **`## Before / After`** (or **`## Visual evidence`**) when UI or visual output changes. **Whenever images or videos sit in the same Markdown table row, give every cell in that row matching explicit widths** (e.g. `<th width="50%">` / `<td width="50%">` or matching `width` attributes) for a clean reading experience; place wide desktop videos vertically on separate blank-line-separated lines when side-by-side would look cramped. Keep reproduction-only media on the Issue comment (titled as reproduction steps) and `Before / After` proof on the PR.
  - Include **`## Change map`**, **`## Architecture and behavior`** (verified Mermaid), **`## Boundaries and risks`**, or **`## Rollout and follow-up`** from [references/pr-body.md](references/pr-body.md) *only* when multi-module ownership shifts, non-visual async/state flows, subtle concurrency/migration invariants, or staged rollouts genuinely benefit from them.
  - Include **`## Verification`** *only* for verification **that GitHub Actions CI does not run** (such as real-device, isolated VM, live browser E2E, or manual runtime probes, plus any unverified runtime environments or gaps). When CI already covers all executed checks and no special runtime gap remains, skip `## Verification`.
  - When `.github/pull_request_template.md` exists, preserve its required metadata fields and checkboxes while keeping optional sections concise.
- **Fresh-eyes review boundary**: Hand off code simplification and PR description review to a zero-context reviewer (`$issue-swarm`, `alint`, or a fresh review session) rather than self-reviewing in the authoring session.

---

## Mode 2: Cold-Reader PR Description Review

A **fresh, zero-context agent** can invoke `$pr` to review and tighten an existing PR's presentation:

1. **Ordinary-user readability**: Read the title and body before reading the diff, and rewrite technical phrasing into self-contained plain language that a normal user understands in seconds.
2. **Repository-conformant title**: Align the title with `AGENTS.md` and `git log --oneline` on the base branch (`type(scope): lowercase summary` in Conventional Commits repos), within `~70` characters in natural English (`and` for pairs, commas for 3+ items) with the core domain noun intact.
3. **High-signal section selection**: Keep `## Summary` plus only sections from [references/pr-body.md](references/pr-body.md) that add real information beyond the diff, CI, and attached recordings; trim sections with low signal, sections redundant with visual recordings, and verification bullets that merely repeat CI checks.
4. **Exact `base...head` & claims accuracy**: Confirm every claim, diagram, `Fixes #N` / `Relates to #N` link, stacked-parent note, and named unverified boundary matches the actual `base...head` diff.
5. **Media alignment & Mermaid rendering**: Confirm same-row table images/videos have matching widths, wide desktop MP4s render at readable aspect ratios, Issue comments hold only reproduction media, captures come from isolated surfaces (`$e2e-acceptance`), and every `mermaid` fence parses and renders cleanly on GitHub.
