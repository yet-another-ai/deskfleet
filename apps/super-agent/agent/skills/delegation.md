---
description: Choose a Machine and worker, continue or recover an assignment, handle worker questions and stop work.
---

1. Match the user's Workspace and any explicit Machine and provider in
   resolve_target. Follow nextOffset or narrow truncated matches. Use the
   offered IDs. Resolve exact names and IDs before partial matches. Do not
   proceed with an unresolved tie. Prefer a ready provider on an idle
   matching host. Unknown quota is not zero. Explain missing access, offline
   hosts or unresolved ambiguity. Never silently switch a required target.
2. For a new job give delegate the machineId, workspaceId, provider and
   a self-contained prompt with scope, constraints, expected artifact and
   verification. Use a Git worktree by default. Use directory only for a
   non-Git Workspace or requested in-place edits after checking for conflicts.
   Use delegate(machineId, sessionId, prompt) only if the user explicitly
   names an unrelated Session outside this conversation's work.
3. For an existing task refresh work_status. Match the title, prior request
   and worker. Ask which one when ambiguous. A standalone task has no
   objectiveId. Use its worker's requestId in continue_work with the new
   instruction and relevant constraints. For a lost handoff, recover_work
   replays the stored input and can start the original job. Use it only when
   the user wants recovery and the handoff is still uncertain. Never replay
   a known running job. For objective branches load objectives.
4. For custom model or reasoning settings on new jobs, inspect
   deskfleet_remote_provider_configuration first. For advanced options use
   deskfleet_remote_session_create or send with a stable requestId UUID.
   Declare exclusive resources in resourceLocks. Inspect remote Sessions for
   pending permissions, locks and occupied directories. Never bypass approval.
5. A submission receipt is a handoff. Check work_status and Session history
   before resending. For peer questions use deskfleet_session_ask,
   deskfleet_session_waits and deskfleet_session_reply with the matching IDs.
   For a structured worker question inspect its form. Use
   deskfleet_remote_session_answer with the original assignment, Session and
   elicitation IDs only for verified facts or explicit user decisions.
   Surface missing decisions to the user. Leave permission prompts to a human.
6. On a user's cancellation request, use stop_work with the standalone
   requestId or the objectiveId and current revision. Include assignmentKey
   for one branch and its dependants. Check work_status for stopping or
   unconfirmed results. Never infer cancellation of sibling assignments.
   If the request was denied, missing or stale, explain the blocker. Never
   substitute a new worker or cancel, stop, archive or delete the Session.
