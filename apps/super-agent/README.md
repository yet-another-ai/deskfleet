# DeskFleet Super Agent

This package runs the cloud coordinator as a private eve service. It keeps
conversations in eve's PostgreSQL Workflow world. The DeskFleet API handles
Team authorization, saves operation receipts and meters tokens. Each cloud
Session belongs to one Team.

## Run the container

Version-tag builds publish `ghcr.io/yet-another-ai/deskfleet-super-agent` for
Linux amd64 and arm64. Use the same version tag as your DeskFleet server.
On a private Docker network shared with the API and PostgreSQL, create an
`eve.env` file with `WORKFLOW_POSTGRES_URL`, `DESKFLEET_SUPER_AGENT_SECRET`,
and the model settings described below. Set `DESKFLEET_SUPER_AGENT_API_URL`
to the Rust API origin reachable from Eve (for example `http://api:8080`).
Use a PostgreSQL hostname reachable from the container.

Set `DESKFLEET_VERSION` to your server's release version and substitute your
application network for `deskfleet`. Run `bootstrap` on the first deployment
and when upgrading `@workflow/world-postgres`, then start the service.

```sh
image="ghcr.io/yet-another-ai/deskfleet-super-agent:${DESKFLEET_VERSION:?}"
docker run --rm --network deskfleet --env-file eve.env "$image" bootstrap
docker run -d --name super-agent --network deskfleet --env-file eve.env "$image"
```

Set `DESKFLEET_SUPER_AGENT_URL=http://super-agent:3100` and the same
`DESKFLEET_SUPER_AGENT_SECRET` on the Rust API. Clients continue to use the
API's public URL. All Eve replicas for this deployment share the workflow
database and the same model configuration.

Eve writes its diagnostic cache to `/var/cache/deskfleet-super-agent` as UID
10001. When deploying with a read-only root filesystem, mount writable temporary
storage there and at `/tmp`. Session history lives in PostgreSQL. `bash`,
`curl`, and `jq` are included for container health checks against
`http://127.0.0.1:3100/eve/v1/health`.

To build the same image from source, use the root flake on a Linux builder:

```sh
nix build .#super-agent-image --out-link result-super-agent-image
docker load --input result-super-agent-image
```

## Run locally

Use the locked mise toolchain from the repository root. Install the workspace
with `mise run install`. Supply `WORKFLOW_POSTGRES_URL` for the eve workflow
database. The database role needs permission to bootstrap the workflow schema.
Set the same private `DESKFLEET_SUPER_AGENT_SECRET` on Eve and the Rust API.
Configure model access in the Eve service's runtime environment.

**Vercel AI Gateway.** Set `AI_GATEWAY_API_KEY` and leave
`DESKFLEET_SUPER_AGENT_BASE_URL` unset. The default model is
`openai/gpt-5.4-mini`. To change it, set `DESKFLEET_SUPER_AGENT_MODEL` to the
model's Gateway ID.

**OpenAI-compatible endpoint.** For a service that implements streaming Chat
Completions, set its API base URL, the model ID it serves and its API key.
For example, an Eve container can reach a model service named `inference`
on the same network with the following settings:

```dotenv
DESKFLEET_SUPER_AGENT_BASE_URL=http://inference:8000/v1
DESKFLEET_SUPER_AGENT_MODEL=my-served-model
DESKFLEET_SUPER_AGENT_API_KEY=<inference-service-key>
DESKFLEET_SUPER_AGENT_CONTEXT_WINDOW_TOKENS=32768
```

Use the base path up to `/v1` if your service exposes
`/v1/chat/completions`. The provider appends `/chat/completions`. Omit
`DESKFLEET_SUPER_AGENT_API_KEY` for an endpoint that accepts unauthenticated
requests. For a private model ID, set the context window to the number of
tokens allocated by your inference server. Eve uses this to compact long
conversations. The endpoint must return usage in its stream for DeskFleet to
charge credits. The Chat Completions adapter maps
`usage.prompt_tokens_details.cached_tokens` to cache reads. Its usage format
leaves cache writes unspecified, so remaining input uses the uncached rate.
Restart the Eve replicas with the updated environment to apply a change.

```sh
mise exec -- pnpm --filter @deskfleet/super-agent db:setup
mise exec -- pnpm --filter @deskfleet/super-agent build
mise exec -- pnpm --filter @deskfleet/super-agent start --host 127.0.0.1 --port 3100
```

Set `DESKFLEET_SUPER_AGENT_URL=http://127.0.0.1:3100` on the Rust server.
Eve connects back to `http://127.0.0.1:8080` by default. Set
`DESKFLEET_SUPER_AGENT_API_URL` on Eve if the Rust server listens elsewhere.
Configure its `DESKFLEET_STATSIG_SERVER_KEY` and `DESKFLEET_STATSIG_ENVIRONMENT`
(default `production`). In that Statsig environment, enable the feature gate
`super_agent` for the intended accounts or Teams. The feature defaults to off,
including on self-hosted installations.
For the repository's local setup, start the dependencies with `mise run infra:up`,
then run `mise -E development run backend:dev`. For a custom database, set the
server's `DATABASE_URL` and use `mise run backend:dev`. Keep eve on the private
application network. Direct public traffic to the DeskFleet API. The package
disables built-in execution tools. Its model calls use the operator's credential.

In Site administration, open **Plan quotas** and set **Monthly credits** for
each hosted plan. On the same page, set the site-wide **credits per token** for
uncached input, output, cache reads and cache writes. The rates default to 1
and apply when a usage event is first recorded. Existing charges retain their
original value. During a rolling upgrade, set custom rates after all API
replicas use credits for admission. Changes to a plan's allowance apply to
existing Teams on their next request. The initial hosted allowance is zero. Select
unlimited to allow new work without a credit cap. Self-hosted deployments can
use their own model account with unlimited credits.

## Dispatch work to a Machine

On the target desktop, open **Settings → Preferences → This computer** and
enable **Allow Super Agent to use this computer**. On a headless daemon, run
`deskfleet-daemon settings set remoteAgents.allowSuperAgent true` (or set
`"allowSuperAgent": true` in `<host directory>/remote-agent-settings.json`).
This single switch grants all hosted machine tools. Super Agent can inspect
Workspaces and providers, create Workspaces and Sessions, send follow-ups,
read Session history, and invoke the machine's configured MCP tools. Turn the
switch off to withdraw access.

Ask Super Agent to list available machines and providers, then describe the
task and the target Workspace. For independent verification, specify what the
implementer may change, what the reviewer should check and any fixture both
must use. Workers can ask one another for evidence. Reopen the same Team
conversation to see the reviewed revision, outstanding questions and the
coordinator’s conclusion.

The built-in DeskFleet MCP connection lists online registrations in the
conversation's Team. Each tool call runs with the current message sender's
login and checks the target's current permissions. Upgrade the target daemon,
API and Eve service together to use hosted dispatch.

### Track work and decisions

Expand **Tasks** above the conversation to see objectives and individual
assignments. **Needs you** distinguishes an approval from a question. Open
the linked worker Session to respond. The link is available while the target
Machine confirms access. The list shows your open work in this conversation
and the eight most recent closed items. A local BYOA assignment without an
objective appears after its first question or result reaches the API.

The hosted coordinator uses `resolve_target` to find a Workspace and provider,
`delegate` to start one assignment and `delegate_with_review` to
pair an implementer with an independent reviewer in the same Git Workspace.
For existing work, the coordinator looks up the task in `work_status`. You
can refer to the task by name. If several tasks match, specify which one.

- “How is the export going?” checks progress without sending another input.
- “Also test CSV export” uses `continue_work` to send a new instruction to
  the original worker after the Machine confirms the task and Session.
- “Retry the export handoff” uses `recover_work` for an uncertain submission.
  It reuses the original input and request ID. This can start the job if it
  never reached the worker.
- “Stop the export” uses `stop_work` for the selected assignment or objective.
  Stopping one branch also stops dependent branches. A pending stop stays
  visible until the Machine confirms it.

`advance_objective` reconciles evidence and submits only ready assignments.
`schedule_work` creates daily or weekly work in a new worktree with an
explicit time zone.
Specify `baseBranch` to start from a named branch on the target Machine.
Hosted worktree schedules report to the original chat. Ask for alerts only
when something goes wrong to use `notifyOn: "exceptions_only"`. Explicit
successes then stay in the run history without sending a chat message.

When the coordinator receives a worker result it checks the assignment and
review status. A dispatch receipt only confirms submission. Worker results
carry a separate sender marker, completion state and journal reference.
The host may still require a human decision before work can continue.

### Manage memory

Open **Memory** or ask the hosted coordinator to remember, list, correct or
forget a note. A note can describe a role, preference, decision, lesson or
fact. For example, ask it to remember your preferred release summary format.
Roles guide replies and grant no authority. Keep permissions, secrets and
live task status out of notes. Other Team members may see the agent's replies.

Each member can keep 100 notes per Team. A topic takes up to 48 characters
and a note takes up to 240. On each human turn, Eve loads up to 12 current
notes from that sender, ranking role and language preferences, matching
topics and words, then recency. Ask for a specific topic to search the full
list. Automated Worker results do not load or change memory.

After a turn, a short standalone preference such as “Always reply in
English” or “Always use mise run check” can appear in **Memory** for review.
Only recognized reply languages, concise reply styles and a small set of
verification commands can become suggestions. Eve verifies the original
sender's message and keeps up to 10 suggestions. Choose **Remember** to
activate one or **Dismiss** to discard it. A suggested command never runs
as part of learning a preference.

Use **Edit history** to view prior versions and undo the latest correction.
The last 64 prior versions are retained across topics. Saving checks the
current revision so a stale edit cannot overwrite a newer one. **Forget**
permanently removes that topic, its history and pending suggestion. Earlier
chat messages remain. Removing Team membership clears the entire document.

### Evaluate the coordinator

Run the deterministic tests first. List cases without model credentials.
With the model settings above in the shell, run the last command to evaluate
tool choices, arguments, order and replies against the configured model.
Repeated runs consume model tokens.

```sh
mise exec -- node --test apps/super-agent/tests/*.test.ts
mise exec -- node apps/super-agent/scripts/eval.ts --list
mise exec -- node apps/super-agent/scripts/eval.ts --repeat 3 --json
```

The runner starts a temporary local Eve app with the same model, prompt,
skills and tools. Only its local test channel permits stubbed tools.
Fixtures replace Machine operations and the app has no DeskFleet service
credential. The production channel does not grant stub access. A separate
service smoke test uses a scripted model with real Eve, PostgreSQL and
Actix to exercise authenticated calls and callbacks.

The `deskfleet.coordinator.call` and `deskfleet.coordinator.turn` log events
share Session and turn IDs. Calls include the capability name, outcome and
elapsed milliseconds. These events omit inputs, outputs and conversation text.

## Team API

Team members in the rollout can open **Super Agent** from the sidebar in Web
or Desktop, including before connecting their first Machine. Sending the first
message starts a conversation. The conversation list reopens the Team's saved
history. Archive a conversation from its header to remove it from the active
list. Open **Archived sessions** to read or restore it, or confirm deletion
to remove it from the Team's history. Without a selected Machine, the
**Conversations** menu lists both active and archived conversations. For a
machine-backed (BYOA) conversation, the Machine must be online to change its state.

Reaching the monthly credit allowance pauses new messages and keeps history
available to members in the rollout.

All routes are relative to `/api/teams/{teamId}/super-agent` and use the
existing DeskFleet account authentication. Session creation and message delivery take a
client-generated UUID as `operationId`. Reuse it when retrying the same operation.
If a concurrent create returns HTTP 409 while the first is running, retry
with that UUID to get the Session. Each Team member can use the Team's allowance.

| Method and path | Input or result |
| --- | --- |
| GET `/availability` | Read the boolean `enabled` for the authenticated account and selected Team. |
| GET `/memory` | Read the current member's `notes`, previous versions in `history` and unconfirmed `suggestions`. Each item has a key, fact, kind, revision and update time. Conversation edits carry a source Session ID. |
| POST `/memory` | Send an `operationId` UUID, topic `key` and `action`. Use `remember` with `fact` and optional `kind` to add a note. Include its current `revision` to correct, `undo` or `forget` it. For `confirm` or `dismiss`, send the suggestion's revision. Refresh the list on a conflict, missing version or replay. |
| GET `/sessions` | List this Team's conversations by most recent activity, including the engine, archive flag (`archived`), `sessionId`, short `title` and `lastActiveAt` in UTC milliseconds. |
| POST `/sessions` | Send `{"operationId":"<uuid>"}` to create an empty Session and receive `{sessionId}`. Include `message` to deliver the first message and receive `{sessionId, deliveryId}`. |
| POST `/sessions/{sessionId}/messages` | Send `operationId` and `message` to receive `{sessionId, deliveryId}`. |
| POST `/sessions/{sessionId}/cancel` | Send `{turnId}` to request cancellation of that turn. Returns HTTP 204 when the runtime accepts the request. |
| GET `/sessions/{sessionId}/work` | List the sender's tasks and Workers with current status and available Session links. Include `?machineId=...` for BYOA. |
| POST `/sessions/{sessionId}/work/stop` | Send `kind: "assignment"` with its `requestId`, or `kind: "objective"` with `objectiveId` and the displayed `revision`. Include the same BYOA query as for GET. A 204 acknowledges the request. Read work again to check for outstanding stops. Set `resumeOnly: true` to retry previously requested stops without cancelling other branches. |
| POST `/sessions/{sessionId}/archive` | Request cancellation of hosted work and archive the conversation. Returns HTTP 204. |
| POST `/sessions/{sessionId}/restore` | Return a hosted conversation to the active list. Returns HTTP 204. |
| DELETE `/sessions/{sessionId}` | End the hosted Session and remove its entry and transcript access from DeskFleet. A successful deletion and its retries by the owning Team return HTTP 204. Unknown IDs and IDs belonging to another Team return HTTP 404. |
| GET `/sessions/{sessionId}/stream?startIndex=0` | Read stored eve NDJSON through the current tail. Resume at the next stored line. |
| GET `/usage` | Read the effective plan, billing period, credit allowance (`includedCredits`, an integer or `null` for unlimited), credits charged (`usedCredits`, a decimal string), raw model tokens (`usedTokens`), runtime availability and admission decision. `includedTokens` is the legacy name for the allowance. |

Both message endpoints accept a plain string (including Markdown) or an ordered array of
1–64 text and file parts. A file can be the entire message. This request opens
a Session with a screenshot.

```json
{
  "operationId": "ad6df494-c85c-47ad-80ff-c035da204365",
  "message": [
    { "type": "text", "text": "What changed in this screen?" },
    {
      "type": "file",
      "mediaType": "image/png",
      "filename": "screen.png",
      "data": "https://example.com/screens/screen.png"
    }
  ]
}
```

`filename` is optional. `data` can also contain base64 bytes or a data URL. The
gateway accepts up to 35 MiB of JSON per request. Eve applies its upload
policy (25 MiB per file by default). A delivery receipt confirms that Eve
accepted the message. On a retry, send the same operation ID with the same
parts in the same order. The server binds the Session to the Team before
delivering the first message, including when resuming an interrupted create.

For each message the gateway sends the authenticated Team member's account ID
and display name to Eve. Eve keeps that sender context with the conversation
for the model and records the account ID in `delivery.admitted`. The clients
use that ID to show the sender's name from the current Team directory. Messages
sent before sender attribution retain the generic Team member label.
Eve queues messages from a different member behind an active turn so each
turn retains its own sender.

Web and Desktop share the Session transcript, reading controls, previews, and
composer with machine Sessions. The hosted composer reads selected files into
the draft and sends them as base64 file parts when the message is submitted.
It sends pasted text as text parts. This works for a Team without Machines and
uses the message API for the upload.

Eve stages file parts in its sandbox before making them available to the model.
Without a sandbox, Eve can accept the delivery and supply an attachment
availability note in place of the file content. The transcript shows the
filename, or the media type for an unnamed file, when Eve has no public URL.
Public attachment URLs can be opened from the transcript. The cancel action
targets the currently displayed turn and remains available when the Team has
exhausted its allowance.

When rollout is disabled, the other routes return HTTP 404 with code
`super_agent_disabled`. The usage collector continues settling accepted work.

The stream exposes `x-eve-stream-version` and `x-eve-stream-tail-index` to
clients, including browsers on configured Web origins. The tail index is the
zero-based position of the last stored line, or `-1` for an empty stream.

The API polls eve independently of the viewer and records usage at its source
timestamp. At the monthly allowance, new requests receive HTTP 429. Work
accepted before usage arrives can take the recorded total above the allowance.
Retrying a completed create or message with the same operation ID and payload
returns the saved receipt, even after the Session is archived. Restore the
Session to send a new message. After deletion, create and message retries for
that Session return HTTP 404.

Self-hosted eve replays sessions on the same eve version. A framework version
change can strand older conversations even when their history remains readable.
Review [eve's self-hosted upgrade procedure](https://github.com/vercel/eve/blob/main/docs/guides/deployment/self-hosted-operations.md#upgrade-a-self-hosted-agent)
before changing the pinned runtime.
