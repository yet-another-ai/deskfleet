use std::{
    future::poll_fn,
    sync::atomic::{AtomicU64, Ordering},
    task::Poll,
    time::{SystemTime, UNIX_EPOCH},
};

use deskfleet_model::DirectoryBinding;
use sea_orm::{ConnectionTrait, DbBackend, Statement};

use super::*;

#[tokio::test]
async fn local_file_catalog_uses_wal_and_normal_synchronous() {
    static NEXT_ID: AtomicU64 = AtomicU64::new(0);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "deskfleet-wal-normal-{}-{nonce}-{}",
        std::process::id(),
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("catalog.db");
    let local = LocalCatalog::open(&path, "wal-host").await.unwrap();
    let db = local.catalog.database();
    let journal_mode: String = db
        .query_one_raw(Statement::from_string(
            DbBackend::Sqlite,
            "PRAGMA journal_mode",
        ))
        .await
        .unwrap()
        .unwrap()
        .try_get("", "journal_mode")
        .unwrap();
    let synchronous: i64 = db
        .query_one_raw(Statement::from_string(
            DbBackend::Sqlite,
            "PRAGMA synchronous",
        ))
        .await
        .unwrap()
        .unwrap()
        .try_get("", "synchronous")
        .unwrap();
    let foreign_keys: i64 = db
        .query_one_raw(Statement::from_string(
            DbBackend::Sqlite,
            "PRAGMA foreign_keys",
        ))
        .await
        .unwrap()
        .unwrap()
        .try_get("", "foreign_keys")
        .unwrap();
    assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
    assert_eq!(synchronous, 1);
    assert_eq!(foreign_keys, 1);
    local.close().await.unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn snapshot_keeps_workspaces_and_machine_sessions_in_one_transaction() {
    let local = LocalCatalog::open_in_memory("snapshot").await.unwrap();
    let workspace = local
        .create_workspace(
            "before",
            DirectoryBindings::new(vec![DirectoryBinding {
                path: "/before".into(),
            }])
            .unwrap(),
            false,
        )
        .await
        .unwrap();
    let database = local.catalog.database();
    // Hold the only connection so the read and write can be queued in order.
    let gate = database.begin().await.unwrap();
    let snapshot = local.snapshot();
    let write = async {
        let transaction = database.begin().await.unwrap();
        transaction
            .execute_unprepared(&format!(
                "DELETE FROM workspaces WHERE id = {}; \
                 INSERT INTO workspace_sessions (machine_id) VALUES ({}); \
                 INSERT INTO worktrees (session_id) VALUES (last_insert_rowid()); \
                 INSERT INTO worktree_directories (worktree_id, position, path) \
                 VALUES (last_insert_rowid(), 0, '/after')",
                workspace.workspace.id.as_i64(),
                local.machine.id.as_i64(),
            ))
            .await
            .unwrap();
        transaction.commit().await.unwrap();
    };
    let mut snapshot = std::pin::pin!(snapshot);
    let mut write = std::pin::pin!(write);
    poll_fn(|cx| {
        assert!(snapshot.as_mut().poll(cx).is_pending());
        assert!(write.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    gate.rollback().await.unwrap();
    let (snapshot, ()) = tokio::join!(snapshot, write);
    let snapshot = snapshot.unwrap();
    assert_eq!(snapshot.workspaces, vec![workspace.clone()]);
    assert!(snapshot.sessions.is_empty());
    let after = local.snapshot().await.unwrap();
    assert!(after.workspaces.is_empty());
    assert_eq!(after.sessions.len(), 1);
    assert_eq!(
        after.sessions[0].directories.default_directory().path,
        "/after"
    );
    local.close().await.unwrap();
}
