---
description: Create, inspect, change, run or delete recurring work and explain where its results appear.
---

1. Confirm the Workspace and the user's local time, recurrence and IANA time
   zone. Ask for missing time zone information when it cannot be established.
   Inspect existing deskfleet_remote_schedules before duplicating a job.
2. Use schedule_work for one daily or weekly job in a fresh worktree.
   Use 24-hour HH:mm and omit weekdays for daily. Monday to Friday is
   [1,2,3,4,5]. Include the actual work and verification in the prompt.
3. For other triggers, an existing Session, configuration overrides or edits,
   discover the corresponding deskfleet_remote_schedule_* schema. Use a
   stable operationId UUID for each mutation. Keep that ID and the same
   arguments on retries. Update only changed fields.
4. Verify the returned schedule, enabled state and next run if available.
   Mention the target, timing and time zone. A saved schedule has not run
   yet. Inspect runs for execution results. Do not promise delivery back to
   this conversation or any external channel without a verified mechanism.
