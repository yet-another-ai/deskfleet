use super::*;

fn version(row: &Value) -> i64 {
    row["version"].as_str().unwrap().parse().unwrap()
}

#[tokio::test]
async fn outbox_survives_restart_and_rejects_stale_acknowledgements() {
    let file = File::new();
    let local = LocalCatalog::open(&file.0, "host").await.unwrap();
    let created = create(&local).await;
    let first = local.agent_sync_outbox(-1, 128).await.unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(first[0]["sessionId"], "0");
    assert_eq!(first[1]["sessionId"], json!(created.session.id));
    assert_eq!(first[1]["headSeq"], "0");
    let mut session = created.session;
    let mut change = transaction(&session);
    change.events = vec![event(session.id, EventKind::Session, &session)];
    session = local.agent_commit(change).await.unwrap().session.unwrap();
    for _ in 0..20 {
        let mut next = transaction(&session);
        next.events = vec![event(session.id, EventKind::Acp, json!({"message":"test"}))];
        session = local.agent_commit(next).await.unwrap().session.unwrap();
    }
    let mut receipt = transaction(&session);
    receipt.command = Some(command(&local, Some(session.id)).await);
    local.agent_commit(receipt).await.unwrap();
    local.close().await.unwrap();

    let reopened = LocalCatalog::open(&file.0, "host").await.unwrap();
    let pending = reopened.agent_sync_outbox(0, 1).await.unwrap();
    assert_eq!(pending[0]["eventSeq"], "21");
    assert_eq!(pending[0]["headSeq"], "1");
    assert_ne!(pending[0]["receiptRevision"], first[1]["receiptRevision"]);
    assert!(version(&pending[0]) > version(&first[1]));
    reopened
        .agent_sync_ack(first.iter().map(version).collect())
        .await
        .unwrap();
    assert_eq!(reopened.agent_sync_outbox(-1, 128).await.unwrap(), pending);
    reopened
        .agent_sync_ack(vec![version(&pending[0])])
        .await
        .unwrap();
    assert!(
        reopened
            .agent_sync_outbox(-1, 128)
            .await
            .unwrap()
            .is_empty()
    );

    let mut last = transaction(&session);
    last.command = Some(command(&reopened, Some(session.id)).await);
    reopened.agent_commit(last).await.unwrap();
    reopened
        .agent_sync_ack(vec![version(&pending[0])])
        .await
        .unwrap();
    let latest = reopened.agent_sync_outbox(-1, 128).await.unwrap();
    assert_eq!(latest.len(), 1);
    assert!(latest[0]["eventSeq"].is_null() && latest[0]["headSeq"].is_null());
    assert!(version(&latest[0]) > version(&pending[0]));
    reopened.delete_workspace_session(session.id).await.unwrap();
    let deleted = reopened.agent_sync_outbox(-1, 128).await.unwrap();
    assert_eq!(deleted.len(), 1);
    assert_eq!(deleted[0]["sessionId"], "0");
    reopened.close().await.unwrap();
}

#[tokio::test]
async fn catalog_and_session_versions_advance_only_on_commit() {
    let local = LocalCatalog::open_in_memory("versions").await.unwrap();
    let created = create(&local).await;
    let mut pending = local.agent_sync_outbox(-1, 2).await.unwrap();
    let mut invalid = transaction(&created.session);
    invalid.command = Some(command(&local, Some(created.session.id)).await);
    invalid.events = vec![event(999.into(), EventKind::Acp, json!({}))];
    assert!(local.agent_commit(invalid).await.is_err());
    assert_eq!(local.agent_sync_outbox(-1, 2).await.unwrap(), pending);

    let workspace_id = created.session.workspace_id.unwrap();
    let directories = || {
        DirectoryBindings::new(vec![DirectoryBinding {
            path: "/two".into(),
        }])
        .unwrap()
    };
    local
        .update_workspace(workspace_id, "renamed", directories(), None)
        .await
        .unwrap();
    local
        .agent_sync_ack(vec![version(&pending[0])])
        .await
        .unwrap();
    let updated = local.agent_sync_outbox(-1, 1).await.unwrap();
    assert!(version(&updated[0]) > version(&pending[0]));
    pending[0] = updated[0].clone();
    local
        .attach_session_worktree(created.session.id, directories())
        .await
        .unwrap();
    local
        .agent_sync_ack(pending.iter().map(version).collect())
        .await
        .unwrap();
    assert_eq!(
        local.agent_sync_outbox(-1, 1).await.unwrap()[0]["sessionId"],
        "0"
    );
    local
        .delete_workspace_session(created.session.id)
        .await
        .unwrap();
    let before = local.agent_sync_outbox(-1, 1).await.unwrap();
    local.delete_workspace(workspace_id).await.unwrap();
    local
        .agent_sync_ack(vec![version(&before[0])])
        .await
        .unwrap();
    assert_eq!(
        local.agent_sync_outbox(-1, 1).await.unwrap()[0]["sessionId"],
        "0"
    );
    local.close().await.unwrap();
}
