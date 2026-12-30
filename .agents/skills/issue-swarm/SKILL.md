---
name: issue-swarm
description: Autonomous multi-agent issue-to-merge workflow with grab-bag issue splitting, issue-title de-jargoning, blind existential questioning, randomized multi-wave zero-context Challenger and Reviewer sweeps (3-4 fresh passes across the lifecycle), pragmatic >+500-line complexity reflection, one shared GraphQL CI Shepherd, and streaming plain-language updates. Use when tackling multiple GitHub issues concurrently without dumping bloated or under-reviewed PRs onto a human maintainer.
---

# Issue Swarm Workflow

Coordinate multiple agents to split grab-bag issues, reproduce honestly, question existentially, fix minimally, continuously re-audit with **multiple waves of fresh zero-context Challengers and Reviewers**, and shepherd GitHub issues to merge—delivering high throughput **without** dumping bloated diffs or jargon-heavy prompts onto a human maintainer.

## Non-negotiable invariants

1. **Zero author-side or Coordinator-framed bias**: Never ask the author (or a `fork`) to audit its own diff or PR description, and **never feed the author's proposed technical design to an existential Challenger**—pass only the raw Issue, codebase, and open roadmap/refactor issues so fresh agents stay unanchored.
2. **Repeated fresh waves (3–4 zero-context passes, never one-and-done)**: One Challenger or one Reviewer pass is never enough—fixing Round 1 findings often adds new guards, lines, or subtle regressions. Dispatch **brand-new zero-context Challengers and Reviewers 3–4 times** at staggered/randomized intervals across pre-code, mid-flight coding, and post-PR convergence (never reusing a prior reviewer that has already accumulated context bias) until a fresh pass finds zero substantive defects or removable mechanisms.
3. **Split unrelated grab-bag bundles, not cohesive features**: `"1 issue = 1 PR"` applies to cohesive problems. When an audit or umbrella issue bundles *unrelated* subsystems or independent root causes (`"fix A, add B, and move C"`), split those unrelated causes up front (`Relates to #N`, final slice `Fixes #N`) without over-fragmenting one cohesive change into an explosion of tiny PRs.
4. **Existential questioning before patching**: Before writing code, ask whether the feature or behavior should **exist at all** (delete dead/speculative features or close as wontfix instead of patching them) and whether an open refactor/unification issue is about to replace that layer (prefer a small stopgap over building heavy bespoke plumbing on a retiring layer).
5. **Pragmatic complexity check (`>+500` net lines reflection, not blind LOC worship)**: Do not obsess over rigid small line caps—some features genuinely require substantial code. Instead, treat **`>+500` net added lines** (or sprawling multi-subsystem diffs) as an automatic reflection trigger to ask *essential vs. accidental complexity*: does this legitimately need the weight, or can a whole mechanism be deleted or an unrelated sub-problem split out?
6. **Single writer per PR branch**: Never let two agents push to the same branch concurrently. Hand off branch write ownership cleanly and always push with `git push --force-with-lease=<branch>:<expected_oid>` (never bare `--force`).
7. **Zero personal host-screen capture & plain-language streaming**: Follow `$e2e-acceptance` and `$screen-recording` (never capture the user's live personal desktop), de-jargon assigned Issue titles (`<= ~70` chars), ask product decisions in the user's conversation language without internal jargon (explicitly offering *"delete feature / minimal stopgap"* when viable), and stream each green PR immediately.

## End-to-end workflow

```mermaid
flowchart LR
    A["1-2. Triage, check roadmap & split unrelated grab-bag issues"] --> B["3-5. Reproduce, post plain impact & repro steps, claim & clean title"]
    B --> EC["6. Wave 1 Blind Existential Challenger + plain-language decision gate"]
    EC -->|Product / deletion call| U1["Escalate jargon-free option card (include Delete / Stopgap)"]
    U1 --> D
    EC -->|Clear scope| D["7. Implementation + Waves 2-3 randomized fresh Challenger drop-ins"]
    D -.->|"Jittered interval / >+500 net lines"| CH["Fresh Zero-Context Challenger (new agent each wave)"]
    CH -.-> D
    D --> E["8. Track A: $e2e-acceptance + $pr (Draft PR)"]
    E --> F["9. Track B: Multi-wave fresh Zero-Context Reviewers (2-3 passes until clean)"]
    F -->|Substantive cut or bug| E
    F -->|Fresh pass clean| G["10. Mark Ready & shared GraphQL CI Shepherd"]
    G -->|Each PR green| U2["11. Stream ready PR to user immediately"]
```

### Steps 1–2 · Coordinator triage, roadmap check, and grab-bag splitting

1. Inspect open candidate issues **and** open architecture/refactor issues (`gh issue list`) so workers know which subsystems are slated for unification or removal, filtering out tasks that require unavailable physical hardware.
2. **Split unrelated grab-bag issues without causing PR explosion**:
   - Audit tickets often bundle 3–4 unrelated subsystems under one number (`"fix HTML preview, CSV encoding, 3D textures, and PDF zoom"`). Split *genuinely independent* subsystems or diverging OS strategies into separate PRs (`Relates to #N`, final PR `Fixes #N`) up front.
   - Keep naturally coupled changes for one cohesive feature together so PR count does not explode.
3. **Deduplicate and isolate workspaces**: Give each worker one distinct scope in its own isolated worktree (`workspace: "share"` or dedicated `git worktree`).

### Steps 3–5 · Honest reproduction, human-readable Issue comment, claiming, and title cleanup

1. Reproduce the defect in the smallest privacy-safe honest environment (`$e2e-acceptance`), coordinating shared locks/caches (`CARGO_TARGET_DIR`, macOS Tart 2-VM cap, mobile simulators) for scarce local resources.
2. **Allow honest falsification**: If a defect cannot be reproduced or is already fixed on `main`, post a plain, jargon-free comment showing the exact user-level steps tried and why it did not reproduce (with technical proof tucked below), then swap to another task—never fabricate a reproduction.
3. Once reproduced:
   - **Post a human-readable reproduction comment on the GitHub Issue**:
     - Because the original Issue body may contain dense audit notes (which you must **never overwrite**, since it belongs to the original author), your comment must make the ticket immediately understandable to a normal reader:
       1. **User impact**: 1–2 plain sentences stating what actually goes wrong for a person using the product and why it matters (zero internal class/function/protocol names).
       2. **Steps to reproduce**: Clear, numbered user-level steps and observed result (tuck raw stack traces, benchmark numbers, or code pointers into a short `<details>` block below instead of leading with jargon).
     - **Never label Issue comments or video captions `"Before"`**: On an Issue there is no `"After"` yet (*"Before what?"*—and `After` media never belongs on the Issue). Present screenshots/recordings simply as **Reproduction** / **Step-by-step recording**, and write video top-bar captions as plain step actions (`"1. Click localhost link in chat -> opens broken local tab"`) with **no `"Before:"` prefix** and **no code jargon** so the clip works naturally both as a standalone Issue reproduction video and later under `### Before` on the PR.
   - Assign the issue to the maintainer/user.
   - **De-jargon the GitHub Issue title (keep the author's description body intact)**: Rewrite only the Issue *title* (`gh issue edit <N> --title "..."`) when it is stuffed with internal audit codes (`(M10, M11)`, `(S09)`), low-level symbols (`IndexedDB`, `CAS`, `FOR UPDATE`), or `> 70`-char grab-bag clauses—never alter the original author's Issue description body.

### Step 6 · Wave 1 Blind Existential Challenger & first-principles pause (before editing code)

Before touching production code:

1. **Wave 1 — Blind Existential Challenger (brand-new read-only agent, zero author framing)**:
   - Pass **only** the raw Issue, `git log` history of the touched feature, affected files, and open refactor/roadmap issues—**never** the worker's proposed technical design.
   - Interrogate four premise questions first:
     1. **Should this feature or behavior exist at all?** Did real users ask for it, or is it speculative defensive baggage (e.g., an unused full-history print hook) that should be **deleted outright** instead of patched?
     2. **Does an open refactor/roadmap issue make heavy plumbing throwaway work?** If the layer is being unified or retired soon, prefer a small stopgap over hundreds of lines of new endpoints/protocols.
     3. **Does this ticket bundle unrelated subsystems** that belong in separate PRs?
     4. **Can we delete code one layer deeper** instead of adding state machines, queues, or flags?
2. **Plain-language Product Decision Gate**:
   - Whenever the cleanest move involves deleting a questionable feature, choosing a lightweight stopgap over full plumbing, or making a user-visible UX choice, **do not guess**.
   - Escalate a short 2–3 option card in the **user's conversation language**, free of internal class/protocol jargon—explicitly including the *"delete feature / minimal stopgap"* option when viable—while the other `N-1` workers continue unimpeded.

### Step 7 · Implementation, `>+500`-line complexity reflection, and randomized multi-wave Challengers

1. Implement the root-cause fix cleanly (plus formal-spec updates + real-code trace replay when touching concurrency/sync/lifecycle, ensuring standalone test runners also pass without replay-only env vars) and run fast cross-OS pre-checks when touching native/Rust/bridge code.
2. **Continuous, randomized Challenger waves (2–3 additional fresh drop-ins across implementation)**:
   - Quality requires **continuous inspection**, not a single predictable gate. On a staggered/jittered schedule during implementation (using randomized timer intervals and whenever a worker crosses major structural milestones), the Coordinator repeatedly drops in a **brand-new zero-context Challenger** (never reusing Wave 1's agent).
   - Rotate angles across waves:
     - **Premise & accidental-complexity wave**: Did the worker just build a custom state machine, cache, or multi-layer abstraction where deleting code or using an existing primitive works?
     - **Deep-layer technical & security wave (1–2 layers deeper)**: Inspect callers, callees, triggers, CSP, IPC serialization, and Git/OS policy boundaries 1–2 layers below the touched files for silent drops, storms, or security bypasses.
   - **Pragmatic `>+500` net-line complexity trigger**: Do not enforce dogmatic small line limits when a real feature genuinely needs code—but whenever net additions cross **`+500` lines**, automatically trigger a fresh Challenger wave specifically asking: *"Is this `+500`-line weight essential domain logic, or accidental over-engineering / unsplit grab-bag scope that should be cut in half or split?"*
   - Each wave cites concrete `file:line` evidence; the worker either adopts the cut/fix immediately or rebuts with concrete facts (no endless debate loops inside a single wave).

### Steps 8 ∥ 9 · Draft PR delivery and multi-wave fresh Zero-Context Review

- **Track A · Verification & Draft PR (`$e2e-acceptance` + `$baton` + `$pr`)**:
  - Produce symmetric Before/After evidence (`$e2e-acceptance`: zero personal host screen capture; separate equal-dimension MP4s on standalone blank-line-separated lines for GitHub inline `<video>` playback).
  - Sign commits asynchronously via `$baton` (`BATON_ASYNC=1` + `baton_await_approval`), open a Draft PR (`$pr` Mode 1), and **freeze branch writes**.
- **Track B · Multi-wave Zero-Context Code & Cold-Reader PR Review (2–3 fresh waves until clean)**:
  - **Never stop after a single review pass**, because Round 1 bugfixes frequently introduce new edge cases, extra lines, or PR-description drift—and re-asking the *same* reviewer blinds it to its own suggestions.
  - Across **2–3 iterative waves** (spawning a **brand-new zero-context agent** on each wave after the single writer lands the prior wave's fixes with `--force-with-lease=<branch>:<expected_oid>`):
    1. **Macro complexity & split audit**: Question essential vs. accidental weight first (if net additions exceed `+500` lines or bundle unrelated subsystems, demand cutting redundant mechanisms or splitting rather than merely shaving minor helpers; if the lines are genuinely required, approve the weight).
    2. **Adversarial code review (`alint` + `$pragmatic-code-review`)**: Run `alint`, filter untouched legacy hits cross-file, audit correctness/races/security/manifests, delete dead wrappers and low-value tests, and verify formal-spec real-code replay.
    3. **Cold-Reader PR & Issue-comment review (`$pr` Mode 2)**: Read the PR title + body (and check the linked Issue's reproduction comment) cold *before* the diff—verifying 5-second plain comprehension, clear user impact + jargon-free repro steps on the Issue (with no confusing `"Before"` labels on the Issue or inside video step captions), `<= ~70`-char outcome title, claims-vs-diff accuracy, valid Mermaid, verified inline media, and zero CI-redundant verification bullets.
  - **Exit criterion**: Converge and stop spawning review waves once a fresh zero-context Reviewer finds **zero must-fix bugs and zero removable mechanisms** (cap at 3 review waves to prevent nitpick churn; re-record `$e2e-acceptance` media if a wave altered visible UI).

### Step 10 · Mark Ready and register with ONE shared GraphQL CI Shepherd

1. Once the final zero-context review wave passes clean, mark the PR **Ready for Review** (`gh pr ready <pr>`) so the full cross-OS CI matrix runs.
2. **Use ONE shared CI Shepherd for all active PRs** (never spawn `N` polling agents):
   - Poll all watched PRs in **one GraphQL query** on a recurring schedule (every 10–15 minutes) to preserve GitHub REST rate limits for job logs and `--attach` media uploads.
   - If an earlier merge turns a watched PR `CONFLICTING`: `git fetch origin --prune`, rebase in an isolated temporary `/tmp/watch-<pr>` detached worktree, run focused checks, push `--force-with-lease=<branch>:<expected_oid>`, and delete the temp worktree.
   - Inspect failed job logs immediately; rerun confirmed unrelated flakes (`gh run rerun <runId> --failed`), or fix genuine defects (followed by a fresh zero-context sanity check if non-trivial).
   - Cancel the recurring schedule and clean up all temporary worktrees/subagents once zero watched PRs remain pending.

### Step 11 · Streaming per-PR notifications

Never batch all `N` PRs into an end-of-run wall of text. Notify the user immediately (in the user's conversation language) at only two high-signal points per PR:

1. **Product / deletion / scope decision needed** → short, jargon-free option card (explicitly highlighting feature deletion or minimal stopgap options).
2. **PR merge-ready** (multi-wave review converged + Ready & full CI `Gate` green / `CLEAN`) → PR link, 1–2 sentence plain summary, and key proof (E2E evidence, net diff/slimming delta, formal-spec replay) so the user can merge immediately while remaining PRs continue in parallel.

## Skill composition

- **`$e2e-acceptance`** & **`$screen-recording`**: Privacy-safe Before/After reproduction and verification.
- **`$pr`**: Concise PR authoring (Mode 1) and zero-context Cold-Reader PR description review (Mode 2).
- **`$pragmatic-code-review`**: Adversarial correctness, accidental-complexity, and test-value review.
- **`$baton`**: Non-blocking hardware-backed commit signing (`BATON_ASYNC=1` + `baton_await_approval`) across parallel swarm workers.
- **`$needy-remote-command`**: Fast cross-OS compilation pre-checks on remote runners before full CI.
