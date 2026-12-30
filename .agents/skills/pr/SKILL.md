---
name: pr
description: Create, update, and cold-review concise, self-contained GitHub pull requests with gh CLI media attachments (--attach), verified Mermaid diagrams, non-CI-only verification notes, and hardware-aware commit signing. Supports both Author mode (clear PR packaging without biased code self-review) and Cold-Reader Review mode (auditing an existing PR's title, description, claims-vs-diff accuracy, Mermaid validity, and media readability from a zero-context perspective).
---

# Concise Pull Request Packaging & Description Review

Create, update, and review pull requests so a human maintainer—or an ordinary user who has never read the chat log or source code—can understand the change in seconds.

## Mode 1: Authoring or updating a PR

### 1. Title rules

- **State the user-visible problem or outcome directly**: Avoid implementation jargon (`handle`, `reconcile`, internal class names, or obscure abbreviations).
- **Keep it short** (`<= ~70` characters).
- **Cut filler words, keep the core domain noun**:
  - Drop redundant scope words when more specific targets are already named (for example, omit `mobile` when specific platforms like Android and HarmonyOS are listed).
  - Drop low-signal adverbials that context already implies (for example, `in background`).
  - Prefer commas over repeated `and`.
  - Keep the core domain object so the title stays unambiguous (for example, keep `forwards` in port-forwarding fixes).

### 2. Minimal-information body structure

Include only the sections that add genuine new information for this PR—never pad with filler headings (`Motivation`, `File-by-file changes`, `Risks`, `Rollback`) just to look thorough:

- **`## Summary`** *(required)*: Plain, self-contained explanation of what was broken and what changed. Default to **English** in public/English repositories even if the chat is in another language.
- **`## Visual evidence` / `## Before / After`** *(only for UI or visual changes)*: Attach screenshots or recordings. Do **not** write redundant prose repeating what the media already shows clearly.
- **`## How it works`** *(only when multi-actor flow or architecture is non-obvious)*: Use a real fenced `mermaid` diagram—never ASCII box art—and verify it parses cleanly (use supported diagram types, quote labels containing parentheses or brackets like `id["Label (detail)"]`, and avoid HTML tags in labels).
- **`## Verification`** *(only when there is verification CI does NOT cover, or untested gaps to disclose)*: Document real-device/VM runs, E2E recordings, manual checks, and explicitly state untested gaps. Do **not** list unit tests, typechecks, or linters that GitHub Actions CI already runs on the PR.
- **Handling repository PR templates**: If the target repository ships `.github/pull_request_template.md`, keep any **required** checklists or machine-parsed metadata fields (such as issue links, CLA, or breaking-change checkboxes) and omit or condense optional zero-signal sections.

### 3. Visual evidence and `gh --attach` hygiene

- **Separate Issue vs. PR placement**:
  - Put `Before` reproduction evidence on the **Issue** comment.
  - Put `After` (or `Before` + `After`) evidence in the **PR** description—never clutter the Issue thread with After-fix videos.
- **Consistent widths and readable aspect ratios**:
  - When placing multiple images or videos in the same Markdown table row, match their display widths so comparisons align cleanly.
  - Follow `$e2e-acceptance` and `$screen-recording`: for wide desktop/landscape captures, attach **two separate equal-dimension MP4s** (`before.mp4` and `after.mp4`) instead of one unreadable ultra-wide horizontal stitch (`> 2560 px` or `> 2.2:1`).
- **`gh` CLI `--attach` syntax**:
  - Upload local images and videos via `gh pr create --attach` / `gh pr edit --attach`.
  - Images accept alt text via `--attach './shot.png#Short description'`.
  - **Video files (`.mp4`) must NOT include `#alt text`** (`gh` rejects `#alt` on video attachments with `cannot set alt text on video`).

### 4. Scope, splitting, and commit signing

- **Default to Draft PR** (`gh pr create --draft`) until independent review and verification converge.
- **Split diverging directions cleanly**: When an issue splits across incompatible platform strategies or independent sub-projects, create separate PRs, downgrade `Fixes #N` to `Relates to #N` on each split PR, and cross-link sibling PRs so merging one does not prematurely close the issue.
- **Commit signing**: Follow `$baton` when hardware/SSH signing (such as Baton) is configured—attempt a normal signed commit first, only fall back to `--no-gpg-sign` on timeout/offline fallback when permitted or when the user explicitly requests skipping signing, and **never** override an explicit human denial.

### 5. Author boundary

When authoring a PR in the same session that wrote the code, do **not** run an over-engineering or architecture self-review on your own diff here. Authors carry the **curse of knowledge** and rationalize extra layers. Delegate code simplification and adversarial review to a zero-context reviewer (for example via `$issue-swarm`, `alint`, or a fresh review session).

---

## Mode 2: Cold-Reader PR Description Review

Because authors also suffer from the curse of knowledge when writing PR titles and descriptions—and because descriptions often drift after code slimming or PR splitting—a **fresh, zero-context agent** can invoke `$pr` to audit an existing PR's presentation against five checks:

1. **5-second cold readability**: Reading *only* the title and body (without chat history or diff), can a normal user immediately understand what was broken and what changed? Flag and rewrite implementation jargon.
2. **Claims-vs-diff accuracy**: Verify that every claimed fix, diagram, and `Fixes #N` / `Relates to #N` link still matches the current diff after any slimming or splitting, and that untested gaps are disclosed honestly.
3. **Signal-to-noise**: Remove CI-redundant verification bullets, empty template leftovers, and prose that duplicates attached recordings.
4. **Diagram and media integrity**: Confirm Mermaid diagrams are valid real Mermaid (no ASCII art, no broken syntax), table-row media have matching widths, wide desktop captures are separate readable MP4s (not ultra-wide strips), no `After` videos were left on the Issue, and no personal host desktop leaked into captures.
5. **Title polish**: Tighten to `<= ~70` characters with plain wording, commas instead of repeated `and`, no filler scopes/adverbials, and the core domain noun intact.
