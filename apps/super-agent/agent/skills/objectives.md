---
description: Split a goal into assignments, dispatch, reconcile worker results, retry branches and publish one verified conclusion.
---

1. For a single Git Workspace with an implementer and an independent reviewer,
   use delegate_with_review once. It creates the objective and dispatches the
   first assignment. The implementation must commit its changes, leave a clean
   checkout and report the full commit ID. The hosted runtime can release the
   reviewer automatically when that report arrives. Resume with step 3.
   For other plans find deskfleet_team_objective through eve__search. Use its discovered
   schema with eve__tool. Check work_status for an existing objective first.
   For create use a stable objectiveId UUID, explicit acceptance criteria,
   verbatim sharedConstraints from the user's message and ordered assignments.
   The service binds the authenticated original text on create and revise.
   Do not reconstruct or pass userRequest. Do not create from a callback.
2. Each assignment needs a unique key, role, bounded scope, machineId,
   workspaceId, provider, dependsOn and required. Set context explicitly.
   Prefer worktree for Git, specify baseBranch and resourceLocks as needed.
   Order prerequisites first. Use work for independent tasks. Each verify
   depends on one implement and checks that implementation's artifact.
3. Call advance_objective with the objectiveId after creation, on worker
   results and after reconnect. It dispatches ready commands from the stored
   plan. Inspect individual receipts. Repeat advance after uncertain delivery,
   never copy commands into delegate. Working and blocked remain open.
4. Inspect ambiguous findings with report. Clarify competing reports. Attach
   objectiveId, reportId and offset in sourceReports for exact excerpts.
   Rejections go back to implementation. Require a new commit and fresh
   reviewer checkout for each correction. If the reviewer machine lacks
   the commit or the Workspace spans repositories, explain the blocker.
   Never push code without authorization to work around a missing commit.
   Use retry with assignmentKey only for a failed or blocked branch. Change
   placement only when allowed. Preserve unrelated completed work.
5. For changed criteria use revise with expectedRevision, criteria, new
   sharedConstraints and affectedAssignments where appropriate. On a stale
   revision, refresh and confirm the user's intended scope. Use stop_work
   with the objectiveId and current revision to stop a goal. For one branch
   include its exact assignmentKey. This also stops its dependants. Check
   work_status for outstanding stops. Standalone continue_work and
   recover_work cannot change an objective.
6. At awaiting_owner check all required evidence against the criteria. Use
   accept with expectedRevision and a concise, evidence-based conclusion in
   the user's language. The stored conclusion appears in chat automatically.
   Do not publish a second final answer, including after a replay.
