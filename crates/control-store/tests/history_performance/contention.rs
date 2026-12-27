use super::{Fixture, command, snapshot};
use deskfleet_control_store::{ControlStore, Error, HistoryUpload};
use sea_orm::{ConnectionTrait, DatabaseTransaction, DbBackend, Statement, TransactionTrait};
use serde_json::json;
use std::time::{Duration, Instant};
use tokio::time::{sleep, timeout};

const DEADLINE: Duration = Duration::from_secs(10);

pub(super) async fn waiting_on(store: &ControlStore, blocker: i32) -> i32 {
    timeout(DEADLINE, async {
        loop {
            if let Some(row) = store
                .database()
                .query_one_raw(Statement::from_sql_and_values(
                    DbBackend::Postgres,
                    "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
                    vec![blocker.into()],
                ))
                .await
                .unwrap()
            {
                return row.try_get("", "pid").unwrap();
            }
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("operation reached the expected database lock")
}

async fn pid(tx: &DatabaseTransaction) -> i32 {
    tx.query_one_raw(Statement::from_string(
        DbBackend::Postgres,
        "SELECT pg_backend_pid() AS pid",
    ))
    .await
    .unwrap()
    .unwrap()
    .try_get("", "pid")
    .unwrap()
}

fn completion() -> HistoryUpload {
    serde_json::from_value(json!({
        "sessionId":"1","snapshot":snapshot("1", "2", "active"),
        "events":[
            {"sessionId":"1","seq":"1","kind":"acp","payload":{"update":{
                "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ready"}
            }}},
            {"sessionId":"1","seq":"2","kind":"turn","payload":{"state":"completed","id":"1"}}
        ],
        "receiptRevision":"9","commands":[command("12","completed")]
    }))
    .unwrap()
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn completion_does_not_block_unrelated_changes_on_the_same_registration() {
    let f = Fixture::new().await;
    f.catalog(&["1", "2", "3"]).await;
    for id in ["2", "3"] {
        f.store
            .sync_history(&f.machine, id, snapshot(id, "0", "active"), vec![], vec![])
            .await
            .unwrap();
    }

    // Reproduce the old exclusive registration lock and measure a writer
    // behind it. Use observed blocking, never wall-clock speed as an assertion.
    let baseline = f.store.database().begin().await.unwrap();
    baseline
        .execute_unprepared("SELECT id FROM cp_machine_registrations FOR UPDATE")
        .await
        .unwrap();
    let held = Instant::now();
    let blocked = {
        let (store, owner, id) = (f.store.clone(), f.owner.clone(), f.machine.clone());
        tokio::spawn(async move {
            let started = Instant::now();
            store.rename_machine(&owner, &id, "Before").await.unwrap();
            started.elapsed()
        })
    };
    waiting_on(&f.store, pid(&baseline).await).await;
    sleep(Duration::from_millis(150)).await;
    baseline.commit().await.unwrap();
    let baseline_hold = held.elapsed();
    let baseline_wait = blocked.await.unwrap();

    // Stall an actual upload inside search projection. Updates to unrelated
    // Sessions, the catalog and the registration must all commit meanwhile.
    let gate = f.store.database().begin().await.unwrap();
    gate.execute_unprepared("LOCK TABLE cp_search_entries IN ACCESS EXCLUSIVE MODE")
        .await
        .unwrap();
    let writer = {
        let (store, auth) = (f.store.clone(), f.auth.clone());
        tokio::spawn(async move { store.sync_machine_history(&auth, completion()).await })
    };
    let writer_pid = waiting_on(&f.store, pid(&gate).await).await;
    let held = Instant::now();
    let rename = timeout(DEADLINE, async {
        let started = Instant::now();
        f.store
            .rename_machine(&f.owner, &f.machine, "After")
            .await
            .unwrap();
        let rename = started.elapsed();
        let mut renamed = snapshot("2", "0", "active");
        renamed["session"]["title"] = json!("Renamed");
        f.store
            .sync_machine_history(
                &f.auth,
                serde_json::from_value(json!({
                    "sessionId":"2","snapshot":renamed,"events":[]
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        f.catalog(&["1", "2"]).await;
        assert!(matches!(
            f.store.session_snapshot(&f.machine, "3").await,
            Err(Error::NotFound)
        ));
        rename
    })
    .await
    .expect("unrelated changes must not wait for search");
    let unrelated = held.elapsed();
    // A deletion of the uploading Session itself must wait even if this
    // is the first upload and no committed Session row exists yet.
    let deleting = Instant::now();
    let removal = {
        let (store, auth) = (f.store.clone(), f.auth.clone());
        tokio::spawn(async move {
            store
                .save_machine_catalog(&auth, "3", json!({"sessionIds":["2"]}), json!({}))
                .await
        })
    };
    waiting_on(&f.store, writer_pid).await;
    sleep(Duration::from_millis(150)).await;
    let stalled = held.elapsed();
    gate.commit().await.unwrap();
    assert_eq!(writer.await.unwrap().unwrap().0, "2");
    assert!(removal.await.unwrap().unwrap());
    eprintln!(
        "registration FOR UPDATE hold {baseline_hold:?}, rename {baseline_wait:?}; stalled projection {stalled:?}, rename {rename:?}, all unrelated writes {unrelated:?}, same Session removal {:?}",
        deleting.elapsed()
    );
    assert!(matches!(
        f.store.session_snapshot(&f.machine, "1").await,
        Err(Error::NotFound)
    ));
    f.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn revocation_rolls_back_in_flight_upload_before_reenrollment() {
    let f = Fixture::new().await;
    f.catalog(&["1"]).await;
    let gate = f.store.database().begin().await.unwrap();
    gate.execute_unprepared("LOCK TABLE cp_search_entries IN ACCESS EXCLUSIVE MODE")
        .await
        .unwrap();
    let writer = {
        let (store, auth) = (f.store.clone(), f.auth.clone());
        tokio::spawn(async move { store.sync_machine_history(&auth, completion()).await })
    };
    let writer_pid = waiting_on(&f.store, pid(&gate).await).await;
    let start = Instant::now();
    timeout(DEADLINE, f.store.revoke_machine(&f.owner, &f.machine))
        .await
        .unwrap()
        .unwrap();
    let revoked = start.elapsed();
    let replacement = {
        let (store, owner, identity, machine) = (
            f.store.clone(),
            f.owner.clone(),
            f.identity.clone(),
            f.auth.machine.clone(),
        );
        tokio::spawn(async move {
            let start = Instant::now();
            let result = store
                .enroll(
                    &owner,
                    &machine.team_id,
                    "Reactivated",
                    &machine.origin_id,
                    &machine.local_machine_id,
                    json!({}),
                    &identity,
                )
                .await
                .unwrap();
            (start.elapsed(), result)
        })
    };
    waiting_on(&f.store, writer_pid).await;
    gate.commit().await.unwrap();
    assert!(matches!(writer.await.unwrap(), Err(Error::Unauthorized)));
    let (elapsed, (machine, token)) = replacement.await.unwrap();
    eprintln!("revocation during projection {revoked:?}, reactivation including wait {elapsed:?}");
    assert_eq!(machine.id, f.machine);
    let current = f.store.authenticate_machine(&token).await.unwrap();
    assert!(f.store.history_progress(&current).await.unwrap().is_empty());
    assert!(matches!(
        f.store.command_by_operation(&f.machine, "op-12").await,
        Err(Error::NotFound)
    ));
    assert_eq!(
        f.store
            .sync_machine_history(&current, completion())
            .await
            .unwrap()
            .0,
        "2"
    );
    f.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn competing_first_catalogs_apply_the_membership_of_the_winning_revision() {
    let f = Fixture::new().await;
    let gate = f.store.database().begin().await.unwrap();
    gate.execute_unprepared("LOCK TABLE cp_catalog_members IN ACCESS EXCLUSIVE MODE")
        .await
        .unwrap();
    let publish = |revision: &'static str| {
        let (store, auth) = (f.store.clone(), f.auth.clone());
        tokio::spawn(async move {
            store
                .save_machine_catalog(&auth, revision, json!({"sessionIds":[revision]}), json!({}))
                .await
        })
    };
    let older = publish("1");
    let older_pid = waiting_on(&f.store, pid(&gate).await).await;
    let newer = publish("2");
    waiting_on(&f.store, older_pid).await;
    gate.commit().await.unwrap();
    assert!(older.await.unwrap().unwrap());
    assert!(newer.await.unwrap().unwrap());
    assert!(matches!(
        f.store.sync_machine_history(&f.auth, completion()).await,
        Err(Error::NotFound)
    ));
    f.store
        .sync_history(
            &f.machine,
            "2",
            snapshot("2", "0", "active"),
            vec![],
            vec![],
        )
        .await
        .unwrap();
    f.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn receipt_only_upload_requires_neither_json_document_nor_search_projection() {
    let f = Fixture::new().await;
    f.catalog(&["1"]).await;
    f.store
        .sync_history(
            &f.machine,
            "1",
            snapshot("1", "0", "active"),
            vec![],
            vec![],
        )
        .await
        .unwrap();
    // PostgreSQL keeps generated columns and indexes intact across renames.
    // Any direct reference to the original columns now fails at parse time.
    f.store
        .database()
        .execute_unprepared(
            "ALTER TABLE cp_catalogs RENAME COLUMN snapshot TO hidden_catalog;
         ALTER TABLE cp_sessions RENAME COLUMN snapshot TO hidden_session;
         ALTER TABLE cp_search_progress RENAME TO hidden_progress",
        )
        .await
        .unwrap();
    let page = serde_json::from_value(json!({
        "sessionId":"1","snapshotSeq":"0","events":[],"receiptRevision":"7",
        "commands":[command("12","completed")]
    }))
    .unwrap();
    let (watermark, notifications, invalidate) =
        f.store.sync_machine_history(&f.auth, page).await.unwrap();
    assert_eq!(watermark, "0");
    assert!(notifications.is_empty());
    assert!(!invalidate);
    assert_eq!(
        f.store.history_progress(&f.auth).await.unwrap()[0]["receiptRevision"],
        "7"
    );
    assert_eq!(
        f.store
            .command_by_operation(&f.machine, "op-12")
            .await
            .unwrap(),
        command("12", "completed")
    );
    f.close().await;
}
