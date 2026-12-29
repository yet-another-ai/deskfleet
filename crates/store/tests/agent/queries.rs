use super::*;

#[tokio::test]
async fn session_metadata_tracks_commits_and_disappears_on_deletion() {
    let local = LocalCatalog::open_in_memory("metadata").await.unwrap();
    let created = create(&local).await;
    assert_eq!(
        local.agent_session(created.session.id).await.unwrap(),
        Some(created.session.clone())
    );
    let mut changes = transaction(&created.session);
    let running = run(created.session.id, 1);
    changes.runs = vec![running.clone()];
    changes.events = vec![event(created.session.id, EventKind::Run, running)];
    local.agent_commit(changes).await.unwrap();
    let snapshot = local
        .agent_snapshot(created.session.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snapshot.session.last_event_seq.as_i64(), 1);
    assert_eq!(
        local.agent_session(created.session.id).await.unwrap(),
        Some(snapshot.session)
    );
    local
        .delete_workspace_session(created.session.id)
        .await
        .unwrap();
    assert!(
        local
            .agent_session(created.session.id)
            .await
            .unwrap()
            .is_none()
    );
    local.close().await.unwrap();
}

#[tokio::test]
async fn noncanonical_or_unrelated_delete_receipts_do_not_release_admission() {
    let local = LocalCatalog::open_in_memory("receipts").await.unwrap();
    let mut creation = command(&local, None).await;
    creation.method = "_deskfleet/session/create".into();
    let operation_id = creation.operation_id.clone();
    let created = local
        .agent_create_session(AgentCreateSession {
            command: creation,
            workspace_id: None,
            provider: "codex".into(),
            title: "Quota".into(),
            context: SessionContext::Directory,
            inherited_turn_count: 0,
            admission_generation: Some(operation_id.clone()),
            yolo: false,
            yolo_actor: None,
            super_agent: false,
            origin: None,
        })
        .await
        .unwrap();
    let unrelated = create(&local).await;
    let mut rejected = command(&local, Some(created.session.id)).await;
    rejected.method = "_deskfleet/session/delete".into();
    rejected.is_canonical = false;
    rejected.status = CommandStatus::Rejected;
    let mut other = command(&local, Some(unrelated.session.id)).await;
    other.method = "_deskfleet/session/delete".into();
    for receipt in [rejected, other] {
        local
            .agent_commit(AgentCommit {
                command: Some(receipt),
                ..Default::default()
            })
            .await
            .unwrap();
    }
    for id in [created.session.id, unrelated.session.id] {
        local.delete_workspace_session(id).await.unwrap();
    }
    assert!(!local.agent_admission_deleted(&operation_id).await.unwrap());
    let mut canonical = command(&local, Some(created.session.id)).await;
    canonical.method = "_deskfleet/session/delete".into();
    local
        .agent_commit(AgentCommit {
            command: Some(canonical),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(local.agent_admission_deleted(&operation_id).await.unwrap());
    local.close().await.unwrap();
}

#[tokio::test]
async fn command_revision_tracks_receipt_only_changes_and_survives_restart() {
    let file = File::new();
    let local = LocalCatalog::open(&file.0, "revisions").await.unwrap();
    let created = create(&local).await;
    let id = created.session.id;
    let (commands, first) = local.agent_commands_since(id, -1).await.unwrap();
    assert_eq!(commands, vec![created.command.clone()]);
    assert!(first > 0);
    assert_eq!(
        local.agent_commands_since(id, first).await.unwrap(),
        (vec![], first)
    );

    let mut receipt = command(&local, Some(id)).await;
    local
        .agent_commit(AgentCommit {
            command: Some(receipt.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    let (commands, accepted) = local.agent_commands_since(id, first).await.unwrap();
    assert_eq!(commands, vec![receipt.clone()]);
    assert!(accepted > first);
    assert_eq!(
        local
            .agent_session(id)
            .await
            .unwrap()
            .unwrap()
            .last_event_seq
            .as_i64(),
        0
    );
    create(&local).await; // A different Session's revision must not move this cursor.
    assert_eq!(
        local.agent_commands_since(id, accepted).await.unwrap(),
        (vec![], accepted)
    );

    receipt.status = CommandStatus::Completed;
    receipt.completed_at = Some(TIME.into());
    local
        .agent_commit(AgentCommit {
            command: Some(receipt.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    local.close().await.unwrap();
    let local = LocalCatalog::open(&file.0, "revisions").await.unwrap();
    let (commands, completed) = local.agent_commands_since(id, accepted).await.unwrap();
    let index = local.agent_sync_index(&[]).await.unwrap();
    assert_eq!(index.len(), 2);
    let index = local.agent_sync_index(&[id]).await.unwrap();
    assert_eq!(index.len(), 1);
    assert_eq!(index[0]["commandRevision"], completed.to_string());
    assert_eq!(index[0]["session"]["id"], id.to_string());
    assert!(index[0].get("inputs").is_none());
    assert_eq!(commands, vec![receipt]);
    assert!(completed > accepted);
    assert_eq!(
        local.agent_commands_since(id, completed).await.unwrap(),
        (vec![], completed)
    );
    assert!(local.agent_commands_since(id, -2).await.is_err());
    local.close().await.unwrap();
}

#[tokio::test]
async fn snapshot_pages_and_recovery_filter_keep_session_boundaries() {
    let local = LocalCatalog::open_in_memory("batch").await.unwrap();
    let busy = create(&local).await.session;
    let idle = create(&local).await.session;
    let provisioning = create(&local).await.session;
    for session in [&busy, &idle] {
        let mut change = transaction(session);
        let ready = AgentSessionRecord {
            lifecycle: SessionLifecycle::Ready,
            ..session.clone()
        };
        change.session = Some(ready.clone());
        change
            .events
            .push(event(session.id, EventKind::Session, ready));
        if session.id == busy.id {
            let running = run(session.id, 1);
            change
                .events
                .push(event(session.id, EventKind::Run, &running));
            change.runs.push(running);
        }
        local.agent_commit(change).await.unwrap();
    }
    assert_eq!(
        local.agent_recovery_ids().await.unwrap(),
        [busy.id, provisioning.id]
    );
    let missing = AgentSessionId::from(999);
    let page = local
        .agent_snapshots(&[idle.id, missing, busy.id, idle.id])
        .await
        .unwrap();
    assert_eq!(
        page.iter().map(|snap| snap.session.id).collect::<Vec<_>>(),
        [idle.id, busy.id]
    );
    assert!(page[0].runs.is_empty());
    assert_eq!(page[1].runs, [run(busy.id, 1)]);

    // Older session records may lack createdBy. Only the first canonical create/fork
    // receipt qualifies, even if later commands target the same Session.
    let mut first = command(&local, Some(busy.id)).await;
    first.method = "_deskfleet/session/fork".into();
    let expected = first.actor.clone();
    let mut later = command(&local, Some(busy.id)).await;
    later.actor = parse(json!({"kind":"user","userId":"user","deviceId":"device"}));
    later.method = "_deskfleet/session/create".into();
    for receipt in [first, later] {
        local
            .agent_commit(AgentCommit {
                command: Some(receipt),
                ..Default::default()
            })
            .await
            .unwrap();
    }
    let owners = local
        .agent_creation_actors(&[idle.id, missing, busy.id])
        .await
        .unwrap();
    assert_eq!(
        owners.into_iter().collect::<Vec<_>>(),
        [(busy.id, expected)]
    );
    local.close().await.unwrap();
}

#[tokio::test]
async fn metadata_capture_skips_only_details_covered_by_the_receivers_ack() {
    use deskfleet_store::HistoryCursor;
    let local = LocalCatalog::open_in_memory("metadata-capture")
        .await
        .unwrap();
    let session = create(&local).await.session;
    let submitted = command(&local, Some(session.id)).await;
    let input = input(&local, &submitted, 2).await;
    let mut submit = transaction(&session);
    submit.inputs.push(input.clone());
    submit.command = Some(submitted);
    submit.events = vec![
        event(session.id, EventKind::Session, &session),
        event(session.id, EventKind::Input, &input),
    ];
    let mut current = local.agent_commit(submit).await.unwrap().session.unwrap();
    let mut rename = transaction(&current);
    current.title = "After acknowledgement".into();
    rename.session = Some(current.clone());
    rename
        .events
        .push(event(current.id, EventKind::Session, &current));
    local.agent_commit(rename).await.unwrap();
    for (after, snapshot) in [(1, None), (2, None), (1, Some(2)), (2, Some(1))] {
        let cursor = HistoryCursor {
            after_seq: after.into(),
            after_revision: (-1).into(),
            snapshot_seq: snapshot.map(Into::into),
        };
        let capture = local
            .agent_history_captures([(session.id, cursor)].into())
            .await
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(capture.snapshot.session.title, current.title);
        assert_eq!(capture.events[0].seq.as_i64(), after + 1);
        if snapshot.unwrap_or(after) == 1 {
            assert!(capture.base_seq.is_none());
            assert_eq!(capture.snapshot.inputs, std::slice::from_ref(&input));
        } else {
            assert_eq!(capture.base_seq.unwrap().as_i64(), 2);
            assert!(capture.snapshot.inputs.is_empty());
        }
    }
    local.close().await.unwrap();
}

#[tokio::test]
async fn history_capture_bounds_json_before_serialization_and_freezes_receipt_revision() {
    use deskfleet_store::HistoryCursor;
    let local = LocalCatalog::open_in_memory("history-bounds")
        .await
        .unwrap();
    let session = create(&local).await.session;
    let id = session.id;
    let (_, start) = local.agent_commands_since(id, -1).await.unwrap();
    let large = "界".repeat(750_000);
    let mut receipts = Vec::new();
    for index in 0..203 {
        let mut row = command(&local, Some(id)).await;
        if index == 1 {
            row.params.insert("text".into(), large.clone().into());
        }
        receipts.push(row.id);
        local
            .agent_commit(AgentCommit {
                command: Some(row),
                ..Default::default()
            })
            .await
            .unwrap();
    }
    let mut changes = transaction(&session);
    changes.events = ["a", large.as_str(), "b"]
        .into_iter()
        .map(|text| event(id, EventKind::Acp, json!({"text": text})))
        .collect();
    local.agent_commit(changes).await.unwrap();
    let first = local
        .agent_history_captures(
            [(
                id,
                HistoryCursor {
                    after_seq: 0.into(),
                    after_revision: start.into(),
                    snapshot_seq: None,
                },
            )]
            .into(),
        )
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(first.events.len(), 1);
    assert_eq!(first.commands.len(), 1);
    assert!(serde_json::to_vec(&first).unwrap().len() < 32_768);
    for after in [1i64, 2] {
        let events = local
            .agent_history_pages([(id, after.into())].into())
            .await
            .unwrap();
        assert_eq!(events[&id].len(), 1);
        assert_eq!(events[&id][0].seq.as_i64(), after + 1);
    }
    let newer = command(&local, Some(id)).await;
    local
        .agent_commit(AgentCommit {
            command: Some(newer.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    let mut ids = vec![first.commands[0].id];
    let mut cursor = first.next_receipt;
    for expected in [1, 200, 1] {
        let page = local
            .agent_history_receipts(id, cursor.take().unwrap())
            .await
            .unwrap();
        assert_eq!(page.commands.len(), expected);
        ids.extend(page.commands.into_iter().map(|row| row.id));
        cursor = page.next_receipt;
    }
    assert!(cursor.is_none());
    assert_eq!(ids, receipts);
    assert_eq!(
        local
            .agent_commands_since(id, first.revision.as_i64())
            .await
            .unwrap()
            .0,
        vec![newer]
    );
    local.close().await.unwrap();
}

#[tokio::test]
async fn history_capture_pages_keep_independent_session_and_receipt_cursors() {
    use deskfleet_store::HistoryCursor;
    let local = LocalCatalog::open_in_memory("history-capture")
        .await
        .unwrap();
    let mut cursors = std::collections::BTreeMap::new();
    let mut sessions = Vec::new();
    for after in [0, 198] {
        let session = create(&local).await.session;
        let mut changes = transaction(&session);
        changes.events = (0..202)
            .map(|_| event(session.id, EventKind::Run, run(session.id, 1)))
            .collect();
        local.agent_commit(changes).await.unwrap();
        let (_, revision) = local.agent_commands_since(session.id, -1).await.unwrap();
        let after_revision = if after == 0 { -1 } else { revision };
        cursors.insert(
            session.id,
            HistoryCursor {
                after_seq: after.into(),
                after_revision: after_revision.into(),
                snapshot_seq: None,
            },
        );
        sessions.push((session.id, after_revision));
    }
    let captures = local.agent_history_captures(cursors).await.unwrap();
    assert_eq!(captures.len(), 2);
    for (index, capture) in captures.iter().enumerate() {
        let (id, after_revision) = sessions[index];
        assert_eq!(
            capture.snapshot,
            local.agent_snapshot(id).await.unwrap().unwrap()
        );
        let (commands, revision) = local
            .agent_commands_since(id, after_revision)
            .await
            .unwrap();
        assert_eq!(capture.commands, commands);
        assert_eq!(capture.revision.as_i64(), revision);
        assert_eq!(capture.events.len(), [200, 4][index]);
        assert_eq!(capture.events[0].seq.as_i64(), [1, 199][index]);
    }
    let pages = local
        .agent_history_pages(sessions.iter().map(|(id, _)| (*id, 200.into())).collect())
        .await
        .unwrap();
    for (id, events) in pages {
        assert_eq!(events.len(), 2);
        assert!(events.iter().all(|e| e.event.session_id == id));
        assert_eq!(events[0].seq.as_i64(), 201);
    }
}

#[tokio::test]
async fn acknowledged_metadata_queries_are_bounded_across_large_old_inputs() {
    use deskfleet_store::HistoryCursor;
    use sea_orm::{ConnectOptions, Database};

    let file = File::new();
    let mut local = LocalCatalog::open(&file.0, "query ceilings").await.unwrap();
    let mut options = ConnectOptions::new("sqlite:");
    let path = file.0.clone();
    options.map_sqlx_sqlite_opts(move |opts| opts.filename(&path).read_only(true));
    let reader = Database::connect(options).await.unwrap();
    let mut baseline = None;
    for size in [1, 5 * 1024 * 1024] {
        let session = create(&local).await.session;
        let submitted = command(&local, Some(session.id)).await;
        let mut input = input(&local, &submitted, 1).await;
        input.content[0]["text"] = json!("x".repeat(size));
        let mut submit = transaction(&session);
        submit.events = vec![event(session.id, EventKind::Input, &input)];
        submit.inputs.push(input);
        submit.command = Some(submitted);
        let mut current = local.agent_commit(submit).await.unwrap().session.unwrap();
        let (_, revision) = local.agent_commands_since(session.id, -1).await.unwrap();
        let mut rename = transaction(&current);
        current.title = "Changed".into();
        rename.session = Some(current.clone());
        rename
            .events
            .push(event(session.id, EventKind::Session, &current));
        local.agent_commit(rename).await.unwrap();

        let cursor = HistoryCursor {
            after_seq: 1.into(),
            snapshot_seq: Some(1.into()),
            after_revision: revision.into(),
        };
        let meter = sql_meter::SqlMeter::default();
        local.set_query_metrics(meter.start());
        let capture = local
            .agent_history_captures([(session.id, cursor)].into())
            .await
            .unwrap();
        let counts = meter
            .reads(&reader, 12, 8, |row, index| {
                if let Ok(text) = row.try_get_by_index::<Option<String>>(index) {
                    text.map_or(0, |s| s.len())
                } else {
                    row.try_get_by_index::<i64>(index).unwrap();
                    size_of::<i64>()
                }
            })
            .await;
        assert_eq!(*baseline.get_or_insert(counts), counts);
        assert_eq!(capture[0].snapshot.session.title, "Changed");
        assert_eq!(capture[0].base_seq.unwrap().as_i64(), 1);
        assert_eq!(capture[0].events.len(), 1);
        assert!(serde_json::to_vec(&capture).unwrap().len() < 16 * 1024);
    }
    reader.close().await.unwrap();
    local.close().await.unwrap();
}

#[tokio::test]
async fn cleanup_states_return_lightweight_facts_in_request_order() {
    let local = LocalCatalog::open_in_memory("cleanup-states")
        .await
        .unwrap();
    let idle = create(&local).await.session;
    let busy = create(&local).await.session;

    let cmd = command(&local, Some(idle.id)).await;
    let mut delivered = input(&local, &cmd, 1).await;
    delivered.state = InputState::Delivered;
    delivered.author = parse(json!({"kind":"user","userId":"user-42"}));
    delivered.content[0]["text"] = json!("x".repeat(256 * 1024));
    let mut running_run = run(idle.id, 1);
    running_run.state = RunState::Running;
    let finished_turn: AgentTurn = parse(json!({
        "id": local.agent_allocate_id().await.unwrap().to_string(),
        "sessionId": idle.id,
        "initialInputId": delivered.id,
        "dispatchCommandId": cmd.id,
        "runGeneration": 1,
        "state": "completed",
        "startedAt": TIME,
        "endedAt": "2026-10-23T01:00:00Z",
    }));
    let mut idle_change = transaction(&idle);
    idle_change.runs.push(running_run);
    idle_change.inputs.push(delivered.clone());
    idle_change.turns.push(finished_turn.clone());
    idle_change.command = Some(cmd);
    idle_change.events = vec![
        event(idle.id, EventKind::Input, &delivered),
        event(idle.id, EventKind::Turn, &finished_turn),
    ];
    local.agent_commit(idle_change).await.unwrap();

    let mut starting_run = run(busy.id, 1);
    starting_run.state = RunState::Starting;
    let mut busy_change = transaction(&busy);
    busy_change.runs.push(starting_run.clone());
    busy_change.events = vec![event(busy.id, EventKind::Run, &starting_run)];
    local.agent_commit(busy_change).await.unwrap();

    let missing = AgentSessionId::from(999);
    let states = local
        .agent_cleanup_states(&[busy.id, missing, idle.id, busy.id])
        .await
        .unwrap();
    assert_eq!(states.len(), 2);
    assert_eq!(states[0].session.id, busy.id);
    assert!(states[0].busy);
    assert!(states[0].latest_turn.is_none());
    assert!(states[0].first_user_actor.is_none());

    assert_eq!(states[1].session.id, idle.id);
    assert!(!states[1].busy);
    assert_eq!(
        states[1].latest_input_created_at.as_deref(),
        Some(delivered.created_at.as_str())
    );
    assert_eq!(
        states[1]
            .latest_turn
            .as_ref()
            .map(|turn| (turn.state, turn.ended_at.as_deref())),
        Some((TurnState::Completed, Some("2026-10-23T01:00:00Z")))
    );
    assert_eq!(states[1].first_user_actor, Some(delivered.author));
    assert!(serde_json::to_vec(&states).unwrap().len() < 8 * 1024);
    local.close().await.unwrap();
}
