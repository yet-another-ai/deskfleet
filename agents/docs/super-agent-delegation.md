# Super Agent delegation

A developer can ask for a fix and independent verification, close DeskFleet,
and return to one conclusion with the implementation and review evidence. The coordinator owns that request
until it delivers the outcome or explains what requires the user's decision.

Two entry points share this requirement. A Team Super Agent (hosted Eve or a
user-supplied Agent) reaches Sessions through local or remote MCP. A Workspace
Agent runs on one Machine registration and binds the objective and its
assignments to local tickets.
The existing [Session contract](agent-sessions.md) owns inputs, provider turns
and recovery. This contract describes collaboration between Sessions.

## Address a question and return its answer

**Before this change.** An authorized Session could send another Session a prompt,
including a backlog input or a steer to an active turn. The generic send tool
had no reply address or question identifier. Eve could inspect the target by
Session ID. For a followed ordinary Session, a factual answer found by the
Workspace Agent could enter the backlog while the original ACP form still awaited
a response. [MCP inputs](../../apps/daemon/src/mcp/dispatch.ts) ·
[Workspace follow-up](../../apps/daemon/src/super-agent/follow-up-sessions.ts)

**Contract.** When a worker asks a teammate a question, the host
records who asked, who may answer, which assignment is waiting, and which
message a reply answers. The recipient can reply using that question alone.
The host derives the sender and return address from authenticated execution.
A machine Session address includes its Team registration and Session. A hosted
return address identifies the Team-bound Eve conversation. Delivery must
respect current Team membership, host consent and Session access on both legs.

An answer makes the waiting assignment runnable and schedules its owner to
continue, including when the originating coordinator turn has ended. Busy
recipients get pending work at a supported turn boundary. A stopped or archived
assignment stays stopped or archived. Its owner can inspect a late reply.
Unanswered and undeliverable questions remain visible with their destination
and the action needed. Existing backlog and steer remain available for
ordinary prompts.

When a delegated provider pauses on a structured question, the worker daemon
sends the assigning Team coordinator the form, its Session and elicitation IDs,
and the assignment request ID. The notification can wake an idle hosted or
BYOA coordinator. It leaves the assignment open. The coordinator submits the
field values with `deskfleet_session_answer` on the same Machine or
`deskfleet_remote_session_answer` on another Machine. The worker validates the
values against the live form and resumes the waiting provider call in its
original turn. Duplicate delivery of the same answer reuses its receipt.

For a Workspace ticket, the Workspace Agent can fill the worker's form from
an answer in the user's assignment instructions or a later chat reply. When
the available instructions leave a choice open, the pending form stays
available to the user. Permission prompts, URL consent, provider approval
dialogs and secret fields continue through their human interaction paths.

| Acceptance case | Observable outcome |
| --- | --- |
| Q1. B asks A two questions and A replies in reverse order while B is busy. | Each answer appears against its own question. Only the associated wait is released. A duplicate answer causes no second continuation. |
| Q2. A worker finishes after the hosted or BYOA coordinator's turn ends. | The result returns to the originating conversation and triggers continuation when eligible. The user can close the client and need not send another prompt. |
| Q3. A followed ordinary Session awaits a factual ACP form answer. | With authorized evidence and a valid answer for that form, the daemon resolves the exact live elicitation and the waiting provider proceeds. Otherwise the question remains actionable for a person. Verify the request state and the next provider action. |
| Q4. A worker asks for tool approval, consent or a product choice. | The authorized human sees the original request. Peer evidence can inform the decision. Only a human decision resolves it through the existing approval or consent path. |
| Q5. Access is revoked before delivery, or the same local Session ID exists in another Team. | The original wait shows that delivery failed or access is unavailable. No message content reaches the other registration. |
| Q6. A delegated worker opens a form after its coordinator's turn ends. | The coordinator receives the form and can submit the typed values to the exact worker turn. A stale or conflicting answer cannot resume a different request. The worker's final report still returns to its owner. |

## Give one owner responsibility for the whole objective

**Before this change.** The Workspace router grouped a single objective into one
ticket and could dispatch independent requests together. Each ticket bound one
worker Session. When its turn ends, the daemon published the result to the
timeline. The route had no action that waited for an implementation, started an
independent verification, then returned both outcomes to an acceptance owner.
[Routing instructions](../../apps/daemon/src/super-agent/model.ts) ·
[Worker results](../../apps/daemon/src/super-agent/worker.ts)

**Contract.** Keep one user-visible objective. Its owner can assign
several pieces of work, name a prerequisite for each and record which results
are required for delivery. A Workspace ticket owns these assignments locally.
A Team coordinator tracks assignments in its own conversation and addresses
target Sessions through authorized MCP. Each target registration continues to
own its worker Session and execution journal.

For hosted `deskfleet_team_objective` calls, the gateway binds `create` and
`revise` to the authenticated human delivery. It resolves the Session receipt,
checks the sender and message digest against Eve's transcript, and verifies
each quoted constraint. A worker notification carries no human delivery proof.
For BYOA, the daemon checks the supplied `userRequest` against the human input
in the current turn.

The conversation's task list projects both Team objectives and independent
assignments for the current user. The hosted coordinator reads the same view
through the authenticated `deskfleet/work` method. A completed coordinator turn
does not close a task. Direct assignments need a delivered result, and an
objective stays in review until its owner accepts it. A BYOA assignment sent
locally without an objective becomes visible after its first exchange with the
server.

The target daemon maps each request ID back to the original submission and
its verified continuations. Only the current worker turn's pending permission
or question triggers **Needs you**. The task list links to the worker Session
while its registration confirms access. The client treats a hosted callback
as automated input only when Eve records the `deskfleet-worker` issuer on the
admitted delivery. Pasting identical JSON in a human message preserves the
sender and the literal content.

For an implementation and an independent review, the implementer returns a
specific artifact revision. That enables the reviewer to inspect that revision.
A rejection with findings returns the work to the implementer. A new revision
requires a matching verification. When all required outcomes arrive, the owner
evaluates the current acceptance criteria and publishes one conclusion with
evidence or identifies the outstanding condition. The user can see who owns
the next step and open each assignment's evidence.

Git implementation and review assignments both use worktrees. The implementer
returns the full committed Git object ID as `artifact`. The registration checks
the clean worktree HEAD when verifying the terminal turn. Each review starts in
a fresh worktree pinned to that commit through `reviewRevision`. A corrected
commit after rejection needs another review. The selected machine must already
have the commit in the Workspace repository. A missing commit, multiple
repositories, a dirty checkout or a mismatched report prevents verification.
Directory-only pairs retain the report-based workflow for non-Git artifacts.

For hosted conversations, delivery of the current implementation report also
advances the objective and dispatches any required reviewer it releases. The
server checks the current login, revision and report identity before using a
stored command. The coordinator can advance the same objective again after a
disconnect. A direct worker's completed turn is `reported`, and a result whose
delivery cannot be verified is `unverified`. Only an accepted objective shows
as completed. If a Machine cannot confirm a pending assignment, the panel
shows `unavailable` and withholds the Session link.

The panel requests a stop against the original assignment ID or the displayed
objective revision. Work stays `stopping` until the Machine confirms the stop.
On reconnect the panel can reissue pending stops with `resumeOnly`. This does
not extend an earlier branch cancellation to the rest of the objective.

For Team conversations, accepting the objective stores its conclusion, revision
and acceptance time together. The conversation reads that record on reopen,
including if the provider lost the response to its acceptance tool call. The
hosted and BYOA views link each accessible evidence item to its worker Session.
Withdrawing access to a worker removes its evidence from this view.

| Acceptance case | Observable outcome |
| --- | --- |
| O1. A fix requires both implementation and independent verification. | One objective shows both assignments. Dependent verification starts after the artifact is available. Unrelated ready work can run concurrently. The implementer's finished turn leaves the objective open. |
| O2. The reviewer rejects revision 1, then verifies revision 2. | The rejection is routed to the implementer. The owner accepts only evidence for the delivered revision and reports the fix and its verification once. |
| O3. A prerequisite fails or the user stops the objective while verification is pending. | The owner identifies the failed prerequisite or confirms the stop. Dependent work stays blocked or stopped. A late result remains attributable to its assignment and cannot accept the objective. |
| O4. The user continues an existing single-worker ticket or stops one branch of a multi-worker ticket. | Existing tickets and result links still open the original Session. A branch-specific operation acts on the selected assignment. Stopping the objective covers its unfinished assignments. |

## Carry the user's constraints out and the worker's evidence back

**Before this change.** When a request fanned out, the Workspace Agent sent each
worker its rewritten instruction, with selected scope, quotes and evidence.
Shared constraints depended on the rewrite. On the return path the router omitted
worker messages from recent dialogue. It could retrieve history, but a ticket's
default summary held the first 700 characters of the latest report.
[Assignment prompts](../../apps/daemon/src/super-agent/service.ts) ·
[Coordinator context](../../apps/daemon/src/super-agent/router.ts) ·
[Ticket summaries](../../apps/daemon/src/super-agent/worker.ts)

**Contract.** The owner records the common constraints in the user's
words, each assignment's scope, and the current acceptance revision. Every
affected worker receives those constraints and its own assignment. Separate
requests keep their own instructions, attachments and authority. Workers
return a conclusion, the artifact or revision it concerns, evidence references
and any unresolved question. The full authorized report stays retrievable.

When the user quotes a result, resolve that result's identity before selecting
the target for a follow-up. An unquoted reference that uniquely identifies a
visible result should also resolve to that result. If several reports fit, ask
which one before dispatching work. The coordinator may load bounded excerpts
from the source report. The reply and any new assignment retain their link to
the evidence, including when it falls outside recent dialogue.

| Acceptance case | Observable outcome |
| --- | --- |
| C1. The user asks two workers to use the same fixture and tells only the implementer to edit source. | Both receive the exact fixture constraint. The reviewer receives the review scope. Neither receives unrelated instructions or private attachments from another request. |
| C2. The user changes that fixture after dispatch. | Both affected workers see the update. Earlier results remain traceable to the former criteria. Acceptance requires evidence for the current fixture. |
| C3. A long report lists two options after character 700. The user quotes it and asks to apply option two. | The coordinator resolves the cited report, retrieves the actual option and routes the follow-up to the intended assignment. The behavior remains the same after reconnect. |
| C4. Two different workers each offered a second option and the user supplies no distinguishing context. | The coordinator asks one question identifying the candidate reports. No worker acts before the user selects one. |

## Recover an assignment across a lost acknowledgement

**Before this change.** Workspace dispatch persisted separate create and submit
identities before contacting its worker and could reconcile against the target
journal. Generic MCP creation provisioned a Session and then submitted the first
prompt. Each invocation generated fresh operation IDs, including on an explicit
retry after a lost tool result. [Workspace dispatch](../../apps/daemon/src/super-agent/worker.ts)
· [MCP create and send](../../apps/daemon/src/mcp/dispatch.ts)

**Contract.** Give a logical assignment a durable identity at the
caller before dispatch. Persist the target and the exact input under that
identity. A retry of the same request uses the original operation IDs. The
target registration owns its Session, input and command receipts. The caller
recovers the original receipt or shows the outcome as uncertain while evidence
is unavailable. A repeated ID with changed input or destination must surface a
conflict. A deliberately new instruction with identical text gets a new ID.

For a hosted standalone assignment, Eve sends the request ID from
`work_status` to the private `deskfleet/work/control` method. The relay
requires a human delivery and checks the Team, member and conversation.
Worker callbacks may advance an approved objective but cannot dispatch
new standalone work or stop a task.

- `recover_work` replays the stored command against the same registration.
  It preserves the original return address and checks that the original
  login is still valid. Once an answer exists, recovery never resubmits it.
  Only a delivered, completed Worker turn counts as `reported`.
- `continue_work` verifies the live Session in the registration's assignment
  journal and creates a new input. The store checks the original assignment
  when binding that input. A stop or replacement committed during the probe
  blocks the new send. A replay verifies the bound input's parent and prompt,
  then recovers that input independently of later changes to the parent.
- `stop_work` uses the panel's stop path. A standalone stop stores the
  Machine acknowledgement separately so a lost response can be recovered
  offline. An objective stop requires the displayed revision and can select
  one branch and its dependants. A stale revision or invalid branch fails
  without widening the selection.

Hosted coordinators invoke `deskfleet_team_objective` with `action=dispatch`,
`objectiveId` and the ready command's `arguments.requestId`. The server uses
the stored command, rechecks access and returns the Machine, Session and input
receipt. Repeat this call after a lost response. Use `action=retry` to replace
an attempt, optionally with a new Machine and Workspace. Stopped or superseded
commands cannot be dispatched again.

Distinguish a transport retry from an intentional reassignment. On reassignment
record which attempt may satisfy the assignment. Keep late reports attributable
to their original attempt. Only the current attempt may advance dependants or
contribute to acceptance. This rule governs DeskFleet's recorded outcome.
Changes already made in a worker's checkout remain subject to the existing
worktree and review policy.

| Acceptance case | Observable outcome |
| --- | --- |
| R1. Drop the response after Session creation, before submitting the initial prompt. | On retry, recover the created Session and submit the missing input. The target journal contains one worker Session and one initial input. |
| R2. Drop the response after the target commits the input, then retry twice concurrently. | Both callers recover the same Session and input receipt. The target executes one assignment. Exercise local MCP, remote MCP and Workspace dispatch. |
| R3. Reuse a request ID with a changed target or prompt. Then submit identical text intentionally under a new ID. | The conflict produces no new input. The fresh instruction produces its own receipt and input. |
| R4. The target is offline with an unknown outcome. Later, an explicitly superseded worker reports success. | The owner can see the uncertainty and reconcile it on reconnect. The late success is recorded against the old attempt. Only the authorized current attempt may unblock verification. |

## End-to-end acceptance

Run the same implementation-and-review request through a local Workspace Agent
and a Team Super Agent with a worker on another consenting Machine. Cover both
hosted and BYOA coordinator return addresses. During review, ask for evidence,
disconnect the originating client, drop a delivery acknowledgement and replay
the reply after reconnect. Observe the target receipt, the waiting request,
the artifact revision reviewed and the final user-visible conclusion.

The scenario passes when the reviewer resumes on the matching reply, each
logical assignment has one effective execution for the retried delivery, and
the coordinator delivers one conclusion for the accepted revision with links
to both workers' evidence. An unresolved human decision leaves one actionable
question on the original objective.

The [Workspace service tests](../../apps/daemon/src/super-agent/service.test.ts)
exercise rejection, restart, criteria edits and quoted follow-ups through the
router. The [daemon MCP tests](../../apps/daemon/src/agent/mcp.test.ts) drop
creation and submission acknowledgements and inspect both journals. The
[Session tests](../../apps/daemon/src/agent/sessions.test.ts) exercise delivery
to busy or stopped workers.

The [Team HTTP integration](../../apps/server/src/cloud_agent/tests/objective_flow.rs)
uses real PostgreSQL, separate Machine registrations and scripted workers for
both coordinator entry points. The
[Eve service smoke](../../apps/server/src/cloud_agent/tests/image.rs) exercises
a worker result after the human turns have ended and counts admissions in the
actual conversation stream. CI runs the first test with `mise run backend:test`
and the second against the built Super Agent image.

## Machine telemetry, worktree isolation, and conflict-aware scheduling

Coordinators need live machine state, Git/worktree visibility, and worker
lifecycle controls to schedule multi-machine work without collisions:

- **Runtime telemetry & discovery.** `remoteMcpDiscover` (for authorized
  callers only), `deskfleet_remote_machine`, and machine-scoped
  `deskfleet_context` surface live `SystemStatus` (OS/arch, CPU, memory,
  battery), active turn/session/terminal/permission counts, busy directory
  Workspaces, and active resource locks. `deskfleet_remote_machines` derives a
  `scheduling` summary (`idle`, `busyScore`, `os`, `arch`, `activeLocks`,
  `busyDirectoryWorkspaces`) for each available machine and reports
  `unavailableMachines` (`offline`, `access_denied`, `discovery_timeout`)
  without leaking private catalog or transcript state. Session list tools
  (`deskfleet_sessions` / `deskfleet_remote_sessions`) include per-Session live
  `runtime` summaries (`runState`, `busy`, `activeTurnId`, pending input and
  approval counts, `worktreePaths`, `resourceLocks`).
- **Git/worktree orchestration & conflict guards.** Local and remote MCP expose
  read-only `git_branches`, `git_status`, and `git_diff` backed by the daemon's
  existing Git policy layer. `deskfleet_team_objective` assignments support
  `context` (`worktree` or `directory`), `baseBranch`, `configuration`, `yolo`,
  and `resourceLocks`. In addition to `deskfleet_team_objective` planning checks,
  the destination daemon guards local and remote MCP `sessionCreate` with a
  prompt and every `sessionSend`. Within a Team registration, concurrent work
  in distinct directory Sessions in one Workspace requires
  `allowConcurrentDirectory: true`. Overlapping `resourceLocks` require a
  separate `forceResourceLock: true` override.
  The daemon publishes both dimensions synchronously before any journal await,
  then checks busy Sessions, provisions a checkout, switches providers, or
  submits input. Other Workspaces and unrelated locks can proceed. Failed
  attempts release their reservations. Accepted input transfers ownership to
  the busy Session and persists the locks on that Session's journal record so
  a daemon restart can restore them while the Session stays busy. Ownership
  ends when the Session becomes idle, stops, archives, or deletes. Concurrent
  retries of the same operation wait for the first attempt. Only a durable
  submit receipt permits replay without reacquiring locks. A create receipt
  alone requires fresh checks. The [dispatch model](../../specs/daemon_mcp_conflict_guard.qnt)
  exercises these interleavings against the daemon dispatch handlers.
  The [lock lifetime model](../../specs/daemon_mcp_lock_lifetime.qnt) checks
  that a late idle read cannot hide or expire a newer claim.
- **Full lifecycle, unified inspection, and branch recovery.** Local and remote
  MCP expose Session lifecycle controls (`session_cancel`, `session_stop`,
  `session_archive`, `session_restore`, `session_fork`, `session_delete`),
  bounded read-only remote file listing/reading (`file_list`, `file_read`),
  remote Schedule management, Workspace update/delete, and provider
  `provider_probe` / `agent_usage`. `deskfleet_team_objective` adds branch-level
  `retry` (supporting re-routing a single blocked/failed branch to an idle
  machine without invalidating unrelated completed branches), scoped `revise`
  via `affectedAssignments`, and resilient structured result extraction.
- **Workspace Super Agent parity.** The local Workspace Super Agent supports
  `baseBranch` on `create` and `objective` assignments, `gitBranches` and
  `gitStatus` evidence lookups, and inspecting files inside a worker Session's
  isolated worktree via `sessionId`.
