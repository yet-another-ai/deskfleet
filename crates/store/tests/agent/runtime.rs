use super::*;
use deskfleet_store::AgentRuntimeQuery;

#[tokio::test]
async fn long_history_stays_out_of_runtime_queries_and_native_viewer_results() {
    let local = LocalCatalog::open_in_memory("runtime").await.unwrap();
    let mut session = create(&local).await.session;
    let id = session.id;
    let mut inputs = vec![];
    for n in 1..=10 {
        let submission = command(&local, Some(id)).await;
        let mut item = input(&local, &submission, n).await;
        if n < 9 {
            item.state = InputState::Delivered;
        }
        item.content = match n {
            1 => vec![
                json!({"type":"image","data":"a".repeat(1024 * 1024)}),
                json!({"type":"resource","resource":{"text":"😀".repeat(140)}}),
            ],
            2 => vec![json!({"type":"text","text":"short"})],
            3 => vec![json!({"type":"text","text":"tagged","_meta":{"secret":"private"}})],
            8 => vec![json!({"type":"text","text":"x".repeat(70_000)})],
            10 => vec![json!({"type":"text","text":"large pending".repeat(8_000)})],
            _ => vec![json!({"type":"text","text":"x".repeat(256)})],
        };
        let mut changes = transaction(&session);
        changes.command = Some(submission);
        changes.inputs.push(item.clone());
        changes.events.push(event(id, EventKind::Input, &item));
        session = local.agent_commit(changes).await.unwrap().session.unwrap();
        inputs.push(item);
    }
    let mut changes = transaction(&session);
    changes.runs = vec![
        AgentRun {
            state: RunState::Stopped,
            ..run(id, 1)
        },
        run(id, 2),
    ];
    changes.events.push(event(id, EventKind::Run, run(id, 2)));
    local.agent_commit(changes).await.unwrap();
    let runtime = local
        .agent_runtime(id, AgentRuntimeQuery::default())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(runtime.snapshot.inputs, inputs[8..9]);
    assert_eq!(runtime.snapshot.runs, [run(id, 2)]);
    assert!(serde_json::to_vec(&runtime).unwrap().len() < 2048);
    let specific = local
        .agent_runtime(
            id,
            AgentRuntimeQuery {
                generation: Some(1),
                input_id: Some(inputs[1].id),
                include_counts: true,
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(specific.snapshot.runs[0].generation, 1);
    assert_eq!(
        specific.snapshot.inputs,
        [inputs[1].clone(), inputs[8].clone()]
    );
    assert_eq!(specific.turn_count, Some(0));
    assert_eq!(specific.consumed_turn_count, Some(0));
    let telemetry = local.agent_telemetry(&[id, 0.into()]).await.unwrap();
    assert_eq!(telemetry.len(), 1);
    assert_eq!(
        telemetry[&id],
        json!({"runState":"running", "busy":true,
        "pendingInputCount":2,"pendingPermissionCount":0,"pendingElicitationCount":0})
    );
    let viewer = local.agent_viewer_snapshot(id).await.unwrap().unwrap();
    assert!(viewer.compact);
    assert_eq!(viewer.runs, [run(id, 2)]);
    assert_eq!(
        viewer.inputs[0]["content"],
        json!([{"type":"text", "text":"😀".repeat(120)}])
    );
    assert_eq!(viewer.inputs[0]["contentPreview"], true);
    assert_eq!(viewer.inputs[1], json!(inputs[1]));
    assert_eq!(viewer.inputs[2]["contentPreview"], true);
    assert_eq!(viewer.inputs[6], json!(inputs[6]));
    assert_eq!(viewer.inputs[7]["contentPreview"], true);
    assert_eq!(viewer.inputs[9], json!(inputs[9]));
    assert!(serde_json::to_vec(&viewer).unwrap().len() < 128 * 1024);
    assert_eq!(
        local.agent_snapshot(id).await.unwrap().unwrap().inputs,
        inputs
    );
    assert!(
        local
            .agent_runtime(0.into(), Default::default())
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        local
            .agent_viewer_snapshot(0.into())
            .await
            .unwrap()
            .is_none()
    );
    local.close().await.unwrap();
}

#[tokio::test]
async fn result_evidence_keeps_all_authors_and_pending_replies_but_no_prompt_bodies() {
    let local = LocalCatalog::open_in_memory("outbox").await.unwrap();
    let mut session = create(&local).await.session;
    let id = session.id;
    let mut submission = command(&local, Some(id)).await;
    submission.actor = parse(json!({"kind":"user", "userId":"alice", "deviceId":"d", "via":"mcp"}));
    let mut first = input(&local, &submission, 1).await;
    let turn: AgentTurn = parse(json!({
        "id":local.agent_allocate_id().await.unwrap().to_string(),
        "sessionId":id, "initialInputId":first.id, "dispatchCommandId":submission.id,
        "state":"completed", "consumed":true, "startedAt":TIME, "runGeneration":1
    }));
    first.state = InputState::Delivered;
    first.turn_id = Some(turn.id);
    first.content = vec![json!({"type":"text", "text":"private".repeat(50_000),
        "_meta":{"deskfleet/delegation":{"requestId":"request"}}})];
    let mut changes = transaction(&session);
    changes.command = Some(submission);
    changes.runs.push(run(id, 1));
    changes.inputs.push(first.clone());
    changes.turns.push(turn.clone());
    changes.events.push(event(id, EventKind::Turn, &turn));
    session = local.agent_commit(changes).await.unwrap().session.unwrap();
    for n in 2..=5 {
        let mut submission = command(&local, Some(id)).await;
        submission.actor = parse(json!({"kind":"user","userId":"bob"}));
        let mut other = input(&local, &submission, n).await;
        match n {
            2 => {
                other.state = InputState::Delivered;
                other.actual_delivery = Some(ActualDelivery::Steer);
                other.turn_id = Some(turn.id);
            }
            3 => {
                other.state = InputState::Dispatching;
                other.requested_turn_id = Some(turn.id);
                other.requested_delivery = RequestedDelivery::Steer;
            }
            4 => {
                other.author = first.author.clone();
                other.content = vec![json!({"type":"text","text":"private",
                    "_meta":{"deskfleet/sessionExchange":{"continueInputId":first.id}}})];
            }
            _ => {}
        }
        let mut changes = transaction(&session);
        changes.command = Some(submission);
        changes.inputs.push(other.clone());
        changes.events.push(event(id, EventKind::Input, &other));
        session = local.agent_commit(changes).await.unwrap().session.unwrap();
    }
    assert_eq!(local.agent_result_candidates().await.unwrap(), [id]);
    let evidence = local.agent_result_evidence(id).await.unwrap().unwrap();
    assert_eq!(evidence.turns, std::slice::from_ref(&turn));
    assert_eq!(evidence.inputs.len(), 4);
    assert_eq!(
        evidence.inputs[0].content[0]["_meta"]["deskfleet/delegation"]["requestId"],
        "request"
    );
    assert_eq!(evidence.inputs[1].author.user_id.as_deref(), Some("bob"));
    assert_eq!(evidence.inputs[2].state, InputState::Dispatching);
    assert_eq!(
        evidence.inputs[3].content[0]["_meta"]["deskfleet/sessionExchange"]["continueInputId"],
        json!(first.id)
    );
    assert!(
        !serde_json::to_string(&evidence)
            .unwrap()
            .contains("private")
    );
    let mut receipt = command(&local, Some(id)).await;
    receipt.method = "_deskfleet/mcp/result".into();
    receipt.status = CommandStatus::Completed;
    receipt.params = parse(json!({"inputId":first.id,"turnId":turn.id}));
    local
        .agent_commit(AgentCommit {
            command: Some(receipt),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(local.agent_result_candidates().await.unwrap().is_empty());
    assert!(local.agent_result_evidence(id).await.unwrap().is_none());
    local.close().await.unwrap();
}

#[tokio::test]
async fn idle_recovery_ignores_ordinary_or_failed_work_and_selects_ready_system_inputs() {
    let local = LocalCatalog::open_in_memory("backlog").await.unwrap();
    let mut session = create(&local).await.session;
    for n in 1..=3 {
        let submission = command(&local, Some(session.id)).await;
        let mut item = input(&local, &submission, n).await;
        if n > 1 {
            item.author = parse(json!({"kind":"system"}));
        }
        if n == 2 {
            item.error = Some("stalled".into());
        }
        let mut changes = transaction(&session);
        changes.session = Some(AgentSessionRecord {
            lifecycle: SessionLifecycle::Ready,
            ..session.clone()
        });
        changes.command = Some(submission);
        changes.inputs.push(item.clone());
        changes
            .events
            .push(event(session.id, EventKind::Input, &item));
        session = local.agent_commit(changes).await.unwrap().session.unwrap();
        let backlogs = local.agent_system_backlogs().await.unwrap();
        if n == 3 {
            assert_eq!(backlogs, [session.clone()]);
        } else {
            assert!(backlogs.is_empty());
        }
    }
    assert!(local.agent_result_candidates().await.unwrap().is_empty());
    assert!(
        local
            .agent_result_evidence(session.id)
            .await
            .unwrap()
            .is_none()
    );
    local.close().await.unwrap();
}
