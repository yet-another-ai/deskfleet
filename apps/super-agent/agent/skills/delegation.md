---
description: Choose a machine and worker, continue work, handle a worker question or stop a Session.
---

1. Match the user's Workspace and any explicit Machine and provider in
   resolve_target. Follow nextOffset or narrow truncated matches. Use the
   offered IDs. Resolve exact names and IDs before partial matches. Do not
   proceed with an unresolved tie. Prefer a ready provider on an idle
   matching host. Unknown quota is not zero. Explain missing access, offline
   hosts or unresolved ambiguity. Never silently switch a required target.
2. Reuse an existing worker with delegate(machineId, sessionId, prompt).
   For a new job give delegate the machineId, workspaceId, provider and
   a self-contained prompt with scope, constraints, expected artifact and
   verification. Use a Git worktree by default. Use directory only for a
   non-Git Workspace or requested in-place edits after checking for conflicts.
3. For custom model or reasoning settings, inspect
   deskfleet_remote_provider_configuration first. For advanced options use
   deskfleet_remote_session_create or send with a stable requestId UUID.
   Declare exclusive resources in resourceLocks. Inspect remote Sessions for
   pending permissions, locks and occupied directories. Never bypass approval.
4. A submission receipt is a handoff. Check work_status and Session history
   before resending. For peer questions use deskfleet_session_ask,
   deskfleet_session_waits and deskfleet_session_reply with the matching IDs.
   For a structured worker question inspect its form. Use
   deskfleet_remote_session_answer with the original assignment, Session and
   elicitation IDs only for verified facts or explicit user decisions.
   Surface missing decisions to the user. Leave permission prompts to a human.
5. On cancellation identify the affected Session, use the corresponding
   remote_session_cancel or stop tool and check the result. Do not archive
   or delete a Session as a substitute for cancellation. A goal stop that has
   pending or unconfirmed worker receipts still needs remote confirmation.
