# Super Agent delegation requirements

**Status: proposed.** A developer should be able to ask for a fix and an
independent verification, close DeskFleet, and return to one conclusion with
the implementation and review evidence. The coordinator owns that request
until it delivers the outcome or explains what requires the user's decision.

Two entry points share this requirement. A Team Super Agent (hosted Eve or a
user-supplied Agent) reaches Sessions through local or remote MCP. A Workspace
Agent runs on one Machine registration and already binds a ticket to a worker.
The existing [Session contract](agent-sessions.md) owns inputs, provider turns
and recovery. These requirements describe the collaboration between Sessions.

## Address a question and return its answer

**Current behavior.** An authorized Session can send another Session a prompt,
including a backlog input or a steer to an active turn. The generic send tool
has no reply address or question identifier. Eve can inspect the target by
Session ID. For a followed ordinary Session, a factual answer found by the
Workspace Agent can enter the backlog while the original ACP form still awaits
a response. [MCP inputs](../../apps/daemon/src/mcp/dispatch.ts) ·
[Workspace follow-up](../../apps/daemon/src/super-agent/follow-up-sessions.ts)

**Required behavior.** When a worker asks a teammate a question, the host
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

| Acceptance case | Observable outcome |
| --- | --- |
| Q1. B asks A two questions and A replies in reverse order while B is busy. | Each answer appears against its own question. Only the associated wait is released. A duplicate answer causes no second continuation. |
| Q2. A worker finishes after the hosted or BYOA coordinator's turn ends. | The result returns to the originating conversation and triggers continuation when eligible. The user can close the client and need not send another prompt. |
| Q3. A followed ordinary Session awaits a factual ACP form answer. | With authorized evidence and a valid answer for that form, the daemon resolves the exact live elicitation and the waiting provider proceeds. Otherwise the question remains actionable for a person. Verify the request state and the next provider action. |
| Q4. A worker asks for tool approval, consent or a product choice. | The authorized human sees the original request. Peer evidence can inform the decision. Only a human decision resolves it through the existing approval or consent path. |
| Q5. Access is revoked before delivery, or the same local Session ID exists in another Team. | The original wait shows that delivery failed or access is unavailable. No message content reaches the other registration. |

## Give one owner responsibility for the whole objective

**Current behavior.** The Workspace router groups a single objective into one
ticket and can dispatch independent requests together. Each ticket binds one
worker Session. When its turn ends, the daemon publishes the result to the
timeline. The route has no action that waits for an implementation, starts an
independent verification, then returns both outcomes to an acceptance owner.
[Routing instructions](../../apps/daemon/src/super-agent/model.ts) ·
[Worker results](../../apps/daemon/src/super-agent/worker.ts)

**Required behavior.** Keep one user-visible objective. Its owner can assign
several pieces of work, name a prerequisite for each and record which results
are required for delivery. A Workspace ticket owns these assignments locally.
A Team coordinator tracks assignments in its own conversation and addresses
target Sessions through authorized MCP. Each target registration continues to
own its worker Session and execution journal.

For an implementation and an independent review, the implementer returns a
specific artifact revision. That enables the reviewer to inspect that revision.
A rejection with findings returns the work to the implementer. A new revision
requires a matching verification. When all required outcomes arrive, the owner
evaluates the current acceptance criteria and publishes one conclusion with
evidence or identifies the outstanding condition. The user can see who owns
the next step and open each assignment's evidence.

| Acceptance case | Observable outcome |
| --- | --- |
| O1. A fix requires both implementation and independent verification. | One objective shows both assignments. Dependent verification starts after the artifact is available. Unrelated ready work can run concurrently. The implementer's finished turn leaves the objective open. |
| O2. The reviewer rejects revision 1, then verifies revision 2. | The rejection is routed to the implementer. The owner accepts only evidence for the delivered revision and reports the fix and its verification once. |
| O3. A prerequisite fails or the user stops the objective while verification is pending. | The owner identifies the failed prerequisite or confirms the stop. Dependent work stays blocked or stopped. A late result remains attributable to its assignment and cannot accept the objective. |
| O4. The user continues an existing single-worker ticket or stops one branch of a multi-worker ticket. | Existing tickets and result links still open the original Session. A branch-specific operation acts on the selected assignment. Stopping the objective covers its unfinished assignments. |
