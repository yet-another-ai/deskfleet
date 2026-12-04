use super::*;
fn objective() -> Objective {
    Objective::start(read(&json!({"userRequest":"Fix the parser. Use gold.csv.","criteria":"Parser passes the review","sharedConstraints":["Use gold.csv"],
        "assignments":[{"key":"code","role":"implement","scope":"edit parser","machineId":"a","workspaceId":"1","provider":"codex","dependsOn":[],"required":true},
        {"key":"review","role":"verify","scope":"review only","machineId":"b","workspaceId":"2","provider":"claude","dependsOn":["code"],"required":true}]
    })).unwrap()).unwrap()
}
fn advance(obj: &mut Objective) {
    obj.schedule();
    obj.bind_commands(Some("a"))
}
fn report(machine: &str, revision: &str, verdict: &str) -> Value {
    let result = json!({"conclusion":"check the fixture","artifact":revision,"references":["tests/fixtures.rs"],"verdict":verdict});
    json!({"worker":{"machineId":machine,"sessionId":"worker","inputId":"input","turnId":"turn"},"state":"completed",
    "result":format!("```deskfleet-result\n{result}\n```")})
}
#[test]
fn corrected_revision_is_independently_reviewed_and_duplicate_wakes_keep_commands_stable() {
    let mut obj = objective();
    advance(&mut obj);
    let first = obj.commands();
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["tool"], "deskfleet_session_create");
    assert!(
        first[0]["arguments"]["prompt"]
            .as_str()
            .unwrap()
            .contains("Use gold.csv")
    );
    advance(&mut obj);
    assert_eq!(obj.commands(), first);
    obj.observe(0, &report("a", "commit-1", "delivered"));
    advance(&mut obj);
    let review = obj.commands()[0].clone();
    assert_eq!(review["tool"], "deskfleet_remote_session_create");
    assert!(
        review["arguments"]["prompt"]
            .as_str()
            .unwrap()
            .contains("commit-1")
    );
    obj.observe(1, &report("b", "commit-1", "rejected"));
    advance(&mut obj);
    let fix = obj.commands()[0].clone();
    assert_eq!(fix["tool"], "deskfleet_session_send");
    assert_eq!(
        fix["arguments"]["supersedesRequestId"],
        first[0]["arguments"]["requestId"]
    );
    assert!(
        fix["arguments"]["prompt"]
            .as_str()
            .unwrap()
            .contains("check the fixture")
    );
    obj.observe(0, &report("a", "commit-2", "delivered"));
    advance(&mut obj);
    assert_eq!(obj.status(), "working");
    let mut wrong = obj.clone();
    wrong.observe(1, &report("b", "commit-1", "verified"));
    assert_eq!(wrong.status(), "blocked");
    obj.observe(1, &report("b", "commit-2", "verified"));
    advance(&mut obj);
    assert_eq!(obj.status(), "awaiting_owner");
    assert!(obj.commands().is_empty());
    assert_eq!(obj.branches[1].attempts.len(), 2);
}
#[test]
fn revision_and_branch_stop_preserve_old_evidence_and_fence_dependants() {
    let mut obj = objective();
    advance(&mut obj);
    obj.observe(0, &report("a", "rev1", "delivered"));
    advance(&mut obj);
    let wrong = json!({"expectedRevision":1,"userRequest":"Use silver.csv instead","criteria":"updated","sharedConstraints":["silver.csv"],"retiredConstraints":[{"constraint":"Use gold.csv","instruction":"Use silver.csv instead"}]});
    assert!(revise(&mut obj, &wrong).is_err());
    let edit = json!({"expectedRevision":1,"userRequest":"Replace Use gold.csv with silver.csv","criteria":"updated","sharedConstraints":["silver.csv"],"retiredConstraints":[{"constraint":"Use gold.csv","instruction":"Replace Use gold.csv with silver.csv"}]});
    revise(&mut obj, &edit).unwrap();
    revise(&mut obj, &edit).unwrap();
    assert_eq!(obj.revision, 2);
    assert_eq!(obj.shared_constraints, ["silver.csv"]);
    assert_eq!(
        obj.branches[0].attempts[0]
            .evidence
            .as_ref()
            .unwrap()
            .artifact,
        "rev1"
    );
    advance(&mut obj);
    obj.stop(Some("code")).unwrap();
    advance(&mut obj);
    assert!(obj.commands().is_empty());
    assert!(obj.branches.iter().all(|b| b.stopped));
    assert!(
        obj.branches[0]
            .attempts
            .last()
            .unwrap()
            .stop_status
            .is_some()
    );
    assert_eq!(obj.status(), "blocked");
}
#[test]
fn reports_can_be_ambiguous_or_reread_at_an_exact_position() {
    let text = format!("{}\n2. Use the shared decoder", "x".repeat(8000));
    let a = json!({"reportId":"first","assignment":"fix","text":text});
    let b = json!({"reportId":"second","assignment":"review","text":"Option 2: remove it"});
    let reports = vec![a, b];
    assert_eq!(
        report_view(&reports, &json!({"query":"second option"})).unwrap()["status"],
        "clarify"
    );
    let found = report_view(&reports, &json!({"reportId":"first","offset":7980})).unwrap();
    assert!(found["nextOffset"].is_null());
    assert_eq!(
        report_view(&reports, &json!({"reportId":"first"})).unwrap()["nextOffset"],
        6000
    );
    assert!(
        found["text"]
            .as_str()
            .unwrap()
            .contains("Use the shared decoder")
    );
}
#[test]
fn only_the_canonical_assignment_input_can_supply_its_report() {
    let mut obj = objective();
    advance(&mut obj);
    let cmd = &obj.commands()[0];
    let mut input = cmd["arguments"].clone();
    input.as_object_mut().unwrap().remove("yolo");
    assert!(bound_command(
        cmd,
        &json!({"operation":"sessionCreate","input":input})
    ));
    for field in ["workspaceId", "prompt", "provider", "title", "requestId"] {
        let mut other = input.clone();
        other[field] = json!("another value");
        assert!(!bound_command(
            cmd,
            &json!({"operation":"sessionCreate","input":other})
        ));
    }
    assert!(!bound_command(
        cmd,
        &json!({"operation":"sessionSend","input":input})
    ));
    assert!(bound_command(
        cmd,
        &json!({"operation":"local","input":{"localDispatch":{"method":"_deskfleet/session/create","arguments":input}}})
    ));
}

#[test]
fn stopping_one_branch_fences_its_dependants_and_keeps_unrelated_work_runnable() {
    let mut obj = objective();
    let mut independent = obj.branches[0].clone();
    independent.plan.key = "independent".into();
    independent.plan.required = false;
    obj.branches.push(independent);
    advance(&mut obj);
    let original = obj.commands();
    assert_eq!(original.len(), 2);
    obj.stop(Some("code")).unwrap();
    advance(&mut obj);
    assert_eq!(obj.commands(), vec![original[1].clone()]);
    assert!(obj.branches[1].stopped);
    assert!(!obj.branches[2].stopped);
    obj.observe(0, &report("a", "stale-version", "delivered"));
    assert!(obj.branches[0].evidence().is_none());
    obj.observe(2, &report("a", "unrelated-version", "delivered"));
    assert_eq!(obj.status(), "blocked");
    assert!(obj.commands().is_empty());
}

#[test]
fn worktree_configuration_and_yolo_bind_into_objective_commands() {
    let mut obj = Objective::start(
        read(&json!({
            "userRequest": "Build feature X in worktree",
            "criteria": "Feature X verified",
            "sharedConstraints": [],
            "assignments": [
                {
                    "key": "impl",
                    "role": "implement",
                    "scope": "Implement feature X",
                    "machineId": "a",
                    "workspaceId": "1",
                    "provider": "codex",
                    "dependsOn": [],
                    "required": true,
                    "context": "worktree",
                    "baseBranch": "main",
                    "configuration": {"model": "gpt-5", "reasoningEffort": "high"},
                    "yolo": true
                },
                {
                    "key": "parallel_work",
                    "role": "work",
                    "scope": "Parallel docs update in worktree",
                    "machineId": "a",
                    "workspaceId": "1",
                    "provider": "claude",
                    "dependsOn": [],
                    "required": false,
                    "baseBranch": "main"
                }
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    let commands = obj.commands();
    assert_eq!(commands.len(), 2);
    assert_eq!(commands[0]["arguments"]["context"], "worktree");
    assert_eq!(commands[0]["arguments"]["baseBranch"], "main");
    assert_eq!(commands[0]["arguments"]["configuration"]["model"], "gpt-5");
    assert_eq!(commands[0]["arguments"]["yolo"], true);
    // Providing baseBranch without explicit context defaults to worktree, allowing parallel execution on the same workspace.
    assert_eq!(commands[1]["arguments"]["context"], "worktree");
    assert_eq!(commands[1]["arguments"]["baseBranch"], "main");
}

#[test]
fn concurrent_directory_assignments_on_same_machine_and_workspace_are_rejected() {
    let err = Objective::start(
        read(&json!({
            "userRequest": "Do two things",
            "criteria": "Both done",
            "sharedConstraints": [],
            "assignments": [
                {"key": "a", "role": "work", "scope": "Task A", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true},
                {"key": "b", "role": "work", "scope": "Task B", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true}
            ]
        }))
        .unwrap(),
    )
    .unwrap_err();
    assert!(err.message.contains("directory mode"));

    let bad_branch = Objective::start(
        read(&json!({
            "userRequest": "Do one thing",
            "criteria": "Done",
            "sharedConstraints": [],
            "assignments": [
                {"key": "a", "role": "work", "scope": "Task A", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true, "context": "directory", "baseBranch": "main"}
            ]
        }))
        .unwrap(),
    )
    .unwrap_err();
    assert!(
        bad_branch
            .message
            .contains("baseBranch requires context='worktree'")
    );
}

#[test]
fn retry_reroutes_single_branch_to_another_machine_and_preserves_unrelated_work() {
    let mut obj = Objective::start(
        read(&json!({
            "userRequest": "Build frontend and backend",
            "criteria": "Both modules ready",
            "sharedConstraints": [],
            "assignments": [
                {"key": "frontend", "role": "work", "scope": "Build UI", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true, "context": "worktree"},
                {"key": "backend", "role": "work", "scope": "Build API", "machineId": "m1", "workspaceId": "ws2", "provider": "codex", "dependsOn": [], "required": true, "context": "worktree"}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    // Frontend completes using a standard fenced json fallback block.
    let json_fallback = json!({
        "worker": {"machineId": "m1", "sessionId": "s-fe", "inputId": "in-1", "turnId": "t-1"},
        "state": "completed",
        "result": "Done!\n```json\n{\"verdict\":\"delivered\",\"artifact\":\"fe-commit-1\",\"conclusion\":\"UI built\",\"references\":[\"src/App.vue\"]}\n```"
    });
    obj.observe(0, &json_fallback);
    assert!(obj.branches[0].evidence().is_some());
    // Backend fails with malformed result, blocking the objective.
    obj.observe(
        1,
        &json!({
            "worker": {"machineId": "m1", "sessionId": "s-be", "inputId": "in-2", "turnId": "t-2"},
            "state": "completed",
            "result": "I ran into a build error on m1"
        }),
    );
    assert_eq!(obj.status(), "blocked");

    // Retry ONLY backend on an idle machine m2 without losing frontend's completed evidence!
    let prev_be_req = obj.branches[1].attempts[0].request_id.clone();
    obj.retry(
        read(&json!({
            "assignmentKey": "backend",
            "machineId": "m2",
            "workspaceId": "ws2-m2",
            "feedback": "Build on m2 instead and include the structured result block"
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    assert_eq!(obj.status(), "working");
    assert_eq!(obj.branches[0].evidence().unwrap().artifact, "fe-commit-1");
    let cmds = obj.commands();
    assert_eq!(cmds.len(), 1);
    assert_eq!(cmds[0]["assignment"], "backend");
    assert_eq!(cmds[0]["tool"], "deskfleet_remote_session_create");
    assert_eq!(cmds[0]["arguments"]["machineId"], "m2");
    assert_eq!(cmds[0]["arguments"]["workspaceId"], "ws2-m2");
    // Prior attempt had no evidence and was marked stop-pending, so the replacement
    // create must not supersede it (dispatch rejects superseding a stopped assignment).
    assert!(cmds[0]["arguments"].get("supersedesRequestId").is_none());
    assert_eq!(
        obj.branches[1].attempts[0].stop_status.as_deref(),
        Some("pending")
    );
    assert_eq!(obj.branches[1].attempts[0].request_id, prev_be_req);

    // Structured result payload also works directly without text scraping.
    obj.observe(
        1,
        &json!({
            "worker": {"machineId": "m2", "sessionId": "s-be-2", "inputId": "in-3", "turnId": "t-3"},
            "state": "completed",
            "result": "Completed on m2",
            "structuredResult": {"verdict": "delivered", "artifact": "be-commit-2", "conclusion": "API built", "references": ["src/api.rs"]}
        }),
    );
    advance(&mut obj);
    assert_eq!(obj.status(), "awaiting_owner");
}

#[test]
fn scoped_revise_preserves_unaffected_completed_branches() {
    let mut obj = Objective::start(
        read(&json!({
            "userRequest": "Ship A and B",
            "criteria": "A and B pass",
            "sharedConstraints": [],
            "assignments": [
                {"key": "a", "role": "work", "scope": "Task A", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true},
                {"key": "b", "role": "work", "scope": "Task B", "machineId": "m2", "workspaceId": "ws2", "provider": "codex", "dependsOn": [], "required": true}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    obj.observe(0, &report("m1", "rev-a", "delivered"));
    obj.observe(1, &report("m2", "rev-b", "delivered"));
    revise(
        &mut obj,
        &json!({
            "expectedRevision": 1,
            "userRequest": "Update B only",
            "criteria": "A stays; B updated",
            "sharedConstraints": [],
            "affectedAssignments": ["b"]
        }),
    )
    .unwrap();
    advance(&mut obj);
    assert_eq!(obj.branches[0].evidence().unwrap().artifact, "rev-a");
    let cmds = obj.commands();
    assert_eq!(cmds.len(), 1);
    assert_eq!(cmds[0]["assignment"], "b");
}

#[test]
fn concurrent_resource_locks_on_same_machine_are_rejected_while_sequential_locks_pass() {
    let conflict = Objective::start(
        read(&json!({
            "userRequest": "Run two desktop automation jobs",
            "criteria": "Both complete",
            "sharedConstraints": [],
            "assignments": [
                {"key": "gui1", "role": "work", "scope": "GUI 1", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true, "context": "worktree", "resourceLocks": ["Desktop"]},
                {"key": "gui2", "role": "work", "scope": "GUI 2", "machineId": "m1", "workspaceId": "ws2", "provider": "codex", "dependsOn": [], "required": true, "context": "worktree", "resourceLocks": [" desktop "]}
            ]
        }))
        .unwrap(),
    )
    .unwrap_err();
    assert!(conflict.message.contains("resource lock 'desktop'"));

    let mut sequential = Objective::start(
        read(&json!({
            "userRequest": "Run two desktop jobs sequentially",
            "criteria": "Both complete",
            "sharedConstraints": [],
            "assignments": [
                {"key": "gui1", "role": "work", "scope": "GUI 1", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true, "context": "worktree", "resourceLocks": ["desktop"]},
                {"key": "gui2", "role": "work", "scope": "GUI 2", "machineId": "m1", "workspaceId": "ws2", "provider": "codex", "dependsOn": ["gui1"], "required": true, "context": "worktree", "resourceLocks": ["desktop"]}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut sequential);
    assert_eq!(
        sequential.commands()[0]["arguments"]["resourceLocks"],
        json!(["desktop"])
    );
}

#[test]
fn retry_preserves_prior_attempt_machine_id_and_blocks_retry_with_stopped_prerequisite() {
    let mut obj = Objective::start(
        read(&json!({
            "userRequest": "Build and verify feature Y",
            "criteria": "Feature Y verified",
            "sharedConstraints": [],
            "assignments": [
                {"key": "impl", "role": "implement", "scope": "Build Y", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true, "context": "worktree"},
                {"key": "verify", "role": "verify", "scope": "Verify Y", "machineId": "m2", "workspaceId": "ws2", "provider": "claude", "dependsOn": ["impl"], "required": true, "context": "worktree"}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    assert_eq!(
        obj.branches[0].attempts[0].machine_id(&obj.branches[0].plan.machine_id),
        "m1"
    );

    // Reroute impl from m1 to m3 while attempt 0 is still pending.
    obj.retry(
        read(&json!({
            "assignmentKey": "impl",
            "machineId": "m3",
            "workspaceId": "ws1-m3",
            "feedback": "Move off busy m1"
        }))
        .unwrap(),
    )
    .unwrap();
    // Attempt 0 must still record m1 so cancellation targets m1, not m3.
    assert_eq!(
        obj.branches[0].attempts[0].machine_id(&obj.branches[0].plan.machine_id),
        "m1"
    );
    assert_eq!(
        obj.branches[0].attempts[0].stop_status.as_deref(),
        Some("pending")
    );
    advance(&mut obj);
    assert_eq!(
        obj.branches[0].attempts[1].machine_id(&obj.branches[0].plan.machine_id),
        "m3"
    );

    // Stopping impl prevents retrying dependent verify until impl is retried.
    obj.stop(Some("impl")).unwrap();
    let err = obj
        .retry(read(&json!({"assignmentKey": "verify"})).unwrap())
        .unwrap_err();
    assert!(err.message.contains("prerequisite 'impl' is stopped"));
}

#[test]
fn retrying_unrelated_branch_does_not_clear_another_branch_blocker() {
    let mut obj = Objective::start(
        read(&json!({
            "userRequest": "Build A and B",
            "criteria": "Both done",
            "sharedConstraints": [],
            "assignments": [
                {"key": "a", "role": "work", "scope": "Task A", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true, "context": "worktree"},
                {"key": "b", "role": "work", "scope": "Task B", "machineId": "m2", "workspaceId": "ws2", "provider": "codex", "dependsOn": [], "required": true, "context": "worktree"}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    // Branch a produces a malformed report -> sets blocker owned by branch a.
    obj.observe(
        0,
        &json!({
            "worker": {"machineId": "m1", "sessionId": "s-a", "inputId": "in-1", "turnId": "t-1"},
            "state": "completed",
            "result": "no structured block here"
        }),
    );
    assert_eq!(obj.status(), "blocked");
    assert_eq!(obj.blocker_branch.as_deref(), Some("a"));

    // Retrying unrelated branch b must NOT clear branch a's blocker.
    obj.retry(read(&json!({"assignmentKey": "b"})).unwrap())
        .unwrap();
    assert_eq!(obj.status(), "blocked");
    assert_eq!(obj.blocker_branch.as_deref(), Some("a"));

    // Retrying branch a itself clears the blocker cleanly.
    obj.retry(read(&json!({"assignmentKey": "a", "feedback": "Include JSON block"})).unwrap())
        .unwrap();
    assert_eq!(obj.status(), "working");
    assert!(obj.blocker.is_none());
}

#[test]
fn retry_after_session_send_does_not_reuse_old_session_when_spec_changes() {
    let mut obj = Objective::start(
        read(&json!({
            "userRequest": "Build feature Z",
            "criteria": "Feature Z works",
            "sharedConstraints": [],
            "assignments": [
                {"key": "impl", "role": "work", "scope": "Build Z", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true, "context": "worktree", "baseBranch": "main"}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    // First attempt delivers on m1 / s1.
    obj.observe(
        0,
        &json!({
            "worker": {"machineId": "m1", "sessionId": "s1", "inputId": "in-1", "turnId": "t-1"},
            "state": "completed",
            "result": "```deskfleet-result\n{\"verdict\":\"delivered\",\"artifact\":\"rev1\",\"conclusion\":\"v1\",\"references\":[\"a.rs\"]}\n```"
        }),
    );

    // Retry with identical spec reuses s1 via session_send.
    obj.retry(read(&json!({"assignmentKey": "impl", "feedback": "Polish v1"})).unwrap())
        .unwrap();
    advance(&mut obj);
    assert_eq!(obj.commands()[0]["tool"], "deskfleet_remote_session_send");
    assert_eq!(obj.commands()[0]["arguments"]["sessionId"], "s1");

    // Second attempt delivers via that session_send.
    obj.observe(
        0,
        &json!({
            "worker": {"machineId": "m1", "sessionId": "s1", "inputId": "in-2", "turnId": "t-2"},
            "state": "completed",
            "result": "```deskfleet-result\n{\"verdict\":\"delivered\",\"artifact\":\"rev2\",\"conclusion\":\"v2\",\"references\":[\"a.rs\"]}\n```"
        }),
    );

    // Subsequent retry changing provider or baseBranch MUST create a fresh session, not reuse s1.
    // Prior attempt still has evidence (not stop-pending), so create may supersede it.
    let prior_send_req = obj.branches[0].attempts[1].request_id.clone();
    obj.retry(
        read(&json!({
            "assignmentKey": "impl",
            "provider": "claude",
            "baseBranch": "release/2.0",
            "configuration": {"model": "claude-sonnet-4-5"},
            "yolo": true
        }))
        .unwrap(),
    )
    .unwrap();
    assert!(obj.branches[0].attempts[1].stop_status.is_none());
    advance(&mut obj);
    let cmd = &obj.commands()[0];
    assert_eq!(cmd["tool"], "deskfleet_remote_session_create");
    assert_eq!(cmd["arguments"]["provider"], "claude");
    assert_eq!(cmd["arguments"]["baseBranch"], "release/2.0");
    assert_eq!(
        cmd["arguments"]["configuration"]["model"],
        "claude-sonnet-4-5"
    );
    assert_eq!(cmd["arguments"]["yolo"], true);
    assert_eq!(cmd["arguments"]["supersedesRequestId"], prior_send_req);
}

#[test]
fn in_flight_retry_create_omits_supersedes_when_prior_is_stop_pending() {
    let mut obj = Objective::start(
        read(&json!({
            "userRequest": "Build feature on idle machine",
            "criteria": "Feature works",
            "sharedConstraints": [],
            "assignments": [
                {"key": "impl", "role": "work", "scope": "Build", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true, "context": "worktree"}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    let prior_req = obj.branches[0].attempts[0].request_id.clone();
    // Reroute while the first attempt is still in flight (no evidence/outcome).
    obj.retry(
        read(&json!({
            "assignmentKey": "impl",
            "machineId": "m2",
            "workspaceId": "ws1-m2",
            "feedback": "m1 is busy"
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        obj.branches[0].attempts[0].stop_status.as_deref(),
        Some("pending")
    );
    advance(&mut obj);
    let cmd = &obj.commands()[0];
    assert_eq!(cmd["tool"], "deskfleet_remote_session_create");
    assert_eq!(cmd["arguments"]["machineId"], "m2");
    assert!(cmd["arguments"].get("supersedesRequestId").is_none());
    assert_eq!(obj.branches[0].attempts[0].request_id, prior_req);
}

#[test]
fn session_send_forwards_allow_concurrent_directory_override() {
    let mut obj = Objective::start(
        read(&json!({
            "userRequest": "Edit shared checkout",
            "criteria": "Edit lands",
            "sharedConstraints": [],
            "assignments": [
                {"key": "edit", "role": "work", "scope": "Edit files", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true, "context": "directory", "allowConcurrentDirectory": true}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    let create = &obj.commands()[0];
    assert_eq!(create["tool"], "deskfleet_remote_session_create");
    assert_eq!(create["arguments"]["allowConcurrentDirectory"], true);
    obj.observe(
        0,
        &json!({
            "worker": {"machineId": "m1", "sessionId": "s-dir", "inputId": "in-1", "turnId": "t-1"},
            "state": "completed",
            "result": "```deskfleet-result\n{\"verdict\":\"delivered\",\"artifact\":\"rev1\",\"conclusion\":\"v1\",\"references\":[\"a.rs\"]}\n```"
        }),
    );
    obj.retry(read(&json!({"assignmentKey": "edit", "feedback": "Polish the edit"})).unwrap())
        .unwrap();
    advance(&mut obj);
    let send = &obj.commands()[0];
    assert_eq!(send["tool"], "deskfleet_remote_session_send");
    assert_eq!(send["arguments"]["sessionId"], "s-dir");
    assert_eq!(send["arguments"]["allowConcurrentDirectory"], true);
}

#[test]
fn legacy_in_flight_reroute_preserves_original_machine_for_stop() {
    let mut obj = Objective::start(
        read(&json!({
            "userRequest": "Legacy reroute",
            "criteria": "Done",
            "sharedConstraints": [],
            "assignments": [
                {"key": "impl", "role": "work", "scope": "Build", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    // Simulate a persisted in-flight attempt from before session_spec existed.
    obj.branches[0].attempts[0].session_spec = None;
    obj.retry(
        read(&json!({
            "assignmentKey": "impl",
            "machineId": "m2",
            "workspaceId": "ws1-m2",
            "feedback": "Move to m2"
        }))
        .unwrap(),
    )
    .unwrap();
    // Cancellation must still target m1 even though the plan now points at m2.
    assert_eq!(
        obj.branches[0].attempts[0].machine_id(&obj.branches[0].plan.machine_id),
        "m1"
    );
    assert_eq!(obj.branches[0].plan.machine_id, "m2");
    assert_eq!(
        obj.branches[0].attempts[0].stop_status.as_deref(),
        Some("pending")
    );
    advance(&mut obj);
    assert_eq!(
        obj.branches[0].attempts[1].machine_id(&obj.branches[0].plan.machine_id),
        "m2"
    );
    let cmd = &obj.commands()[0];
    assert_eq!(cmd["tool"], "deskfleet_remote_session_create");
    assert_eq!(cmd["arguments"]["machineId"], "m2");
    assert!(cmd["arguments"].get("supersedesRequestId").is_none());
}

#[test]
fn legacy_attempt_without_session_spec_reuses_worker_and_unscoped_blocker_survives_partial_retry() {
    let mut obj = Objective::start(
        read(&json!({
            "userRequest": "Legacy objective",
            "criteria": "Both branches complete",
            "sharedConstraints": [],
            "assignments": [
                {"key": "a", "role": "work", "scope": "Task A", "machineId": "m1", "workspaceId": "ws1", "provider": "codex", "dependsOn": [], "required": true},
                {"key": "b", "role": "work", "scope": "Task B", "machineId": "m2", "workspaceId": "ws2", "provider": "codex", "dependsOn": [], "required": true}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    advance(&mut obj);
    // Simulate a legacy persisted attempt created before session_spec/context existed (with yolo: false persisted).
    obj.branches[0].attempts[0].session_spec = None;
    if let Some(cmd) = obj.branches[0].attempts[0].command.as_mut() {
        cmd["arguments"].as_object_mut().unwrap().remove("context");
        cmd["arguments"]["yolo"] = json!(false);
    }
    obj.observe(
        0,
        &json!({
            "worker": {"machineId": "m1", "sessionId": "s-legacy", "inputId": "in-1", "turnId": "t-1"},
            "state": "completed",
            "result": "```deskfleet-result\n{\"verdict\":\"delivered\",\"artifact\":\"rev1\",\"conclusion\":\"v1\",\"references\":[\"a.rs\"]}\n```"
        }),
    );

    // An unscoped legacy blocker (blocker_branch = None) rejects partial retry before mutating any attempt.
    obj.blocker = Some("Legacy unscoped blocker".into());
    obj.blocker_branch = None;
    let err = obj
        .retry(read(&json!({"assignmentKey": "a", "feedback": "Continue legacy session"})).unwrap())
        .unwrap_err();
    assert!(err.message.contains("unscoped blocker"));
    assert_eq!(obj.blocker.as_deref(), Some("Legacy unscoped blocker"));
    assert!(obj.branches[0].attempts[0].active);

    // Once cleared, retrying branch a reuses the existing legacy worker session via session_send.
    obj.blocker = None;
    obj.retry(read(&json!({"assignmentKey": "a", "feedback": "Continue legacy session"})).unwrap())
        .unwrap();
    advance(&mut obj);
    let cmd = obj
        .commands()
        .into_iter()
        .find(|c| c["assignment"] == "a")
        .unwrap();
    assert_eq!(cmd["tool"], "deskfleet_remote_session_send");
    assert_eq!(cmd["arguments"]["sessionId"], "s-legacy");
}
