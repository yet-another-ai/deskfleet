use super::{Fixture, command, event, snapshot};
use deskfleet_control_store::Error;
use sea_orm::{ConnectionTrait, DatabaseTransaction, DbBackend, Statement, TransactionTrait};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::timeout;

impl Fixture {
    async fn page(&self, after: Option<&str>, epoch: Option<&str>, limit: u32) -> Value {
        let mut page = self
            .store
            .sync_changes(
                &self.owner,
                &self.auth.machine.team_id,
                &self.auth.machine.machine_id,
                after,
                epoch,
                limit,
            )
            .await
            .unwrap();
        for change in page["changes"].as_array_mut().unwrap() {
            let age = change.as_object_mut().unwrap().remove("ageMs").unwrap();
            assert!(age.is_u64());
        }
        page
    }

    async fn upload(&self, upload: Value) {
        self.store
            .sync_machine_history(&self.auth, serde_json::from_value(upload).unwrap())
            .await
            .unwrap();
    }

    async fn uncommitted_head(&self, id: &str) -> DatabaseTransaction {
        let tx = self.store.database().begin().await.unwrap();
        tx.execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "INSERT INTO cp_session_heads(registration_id, session_id, seq, summary) VALUES ($1, $2, 1, '{}')",
            [self.machine.parse::<i64>().unwrap().into(), id.into()],
        )).await.unwrap();
        tx
    }
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn journal_covers_only_new_inventory_heads_history_receipts_and_tombstones() {
    let f = Fixture::new().await;
    let baseline = f.page(None, None, 1).await;
    let epoch = baseline["epoch"].as_str().unwrap();
    assert_eq!(baseline["cursor"], "0");
    f.catalog(&["1", "2"]).await;
    f.catalog(&["1", "2"]).await;
    // A retry can re-notify the socket without growing the durable journal.
    for _ in 0..2 {
        f.store
            .publish_session_heads(
                &f.auth,
                vec![snapshot("1", "1", "active"), snapshot("2", "1", "active")],
            )
            .await
            .unwrap();
    }
    let first = f.page(Some("0"), Some(epoch), 2).await;
    assert_eq!(
        first,
        json!({
            "epoch":epoch, "cursor":"3", "through":"2",
            "changes":[{"seq":"1"},{"seq":"2","sessionId":"1"}]
        })
    );
    let initial = json!({"sessionId":"1","snapshot":snapshot("1","1","active"),"events":[]});
    let events = json!({"sessionId":"1","snapshotSeq":"1","events":[event("1")]});
    let commands = json!({
        "sessionId":"1","snapshotSeq":"1","events":[],"receiptRevision":"1","moreCommands":true,
        "commands":[command("1","completed"),command("2","completed")]
    });
    let receipt = json!({"sessionId":"1","snapshotSeq":"1","events":[],"receiptRevision":"1"});
    let archive =
        json!({"sessionId":"1","snapshot":snapshot("1","2","archived"),"events":[event("2")]});
    // Snapshot, receipt, and command pages publish. An event page that closes
    // a contiguous gap publishes once; later event-only pages stay quiet.
    for upload in [&initial, &events, &commands, &receipt, &archive] {
        f.upload((*upload).clone()).await;
        f.upload((*upload).clone()).await;
    }
    assert_eq!(f.page(None, None, 1).await["cursor"], "8");
    f.catalog(&["2"]).await;
    let rest = f.page(Some("2"), Some(epoch), 256).await;
    assert_eq!(
        rest,
        json!({
            "epoch":epoch,"cursor":"9","through":"9",
            "changes":[
                {"seq":"3","sessionId":"2"},{"seq":"4","sessionId":"1"},
                {"seq":"5","sessionId":"1"},{"seq":"6","sessionId":"1"},
                {"seq":"7","sessionId":"1"},{"seq":"8","sessionId":"1"},
                {"seq":"9"}
            ]
        })
    );
    assert_eq!(
        f.page(Some("9"), Some(epoch), 1).await,
        f.page(None, None, 1).await
    );
    for (after, previous) in [("10", epoch), ("2", "another-registration")] {
        assert_eq!(
            f.page(Some(after), Some(previous), 1).await,
            json!({"epoch":epoch,"cursor":"9","through":"9","changes":[],"reset":true})
        );
    }
    f.store
        .database()
        .execute_unprepared("DELETE FROM cp_sync_changes WHERE seq IN (5,9)")
        .await
        .unwrap();
    for after in ["3", "8"] {
        assert_eq!(f.page(Some(after), Some(epoch), 256).await["reset"], true);
    }
    f.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn event_pages_publish_only_when_they_close_a_leading_snapshot_gap() {
    let f = Fixture::new().await;
    f.catalog(&["1"]).await;
    let baseline = f.page(None, None, 1).await;
    let epoch = baseline["epoch"].as_str().unwrap();
    let after = baseline["cursor"].as_str().unwrap().to_owned();
    f.upload(json!({
        "sessionId":"1",
        "snapshot":snapshot("1","3","active"),
        "events":[event("1")]
    }))
    .await;
    let after_snapshot = f.page(Some(&after), Some(epoch), 8).await;
    assert_eq!(
        after_snapshot["changes"],
        json!([{"seq": after_snapshot["changes"][0]["seq"].clone(), "sessionId":"1"}])
    );
    let cursor = after_snapshot["cursor"].as_str().unwrap().to_owned();
    // Still behind the snapshot: continuation pages must not grow the journal.
    f.upload(json!({"sessionId":"1","snapshotSeq":"3","events":[event("2")]}))
        .await;
    assert_eq!(
        f.page(Some(&cursor), Some(epoch), 8).await["changes"],
        json!([])
    );
    // Catching the snapshot publishes once for offline open readers.
    f.upload(json!({"sessionId":"1","snapshotSeq":"3","events":[event("3")]}))
        .await;
    let closed = f.page(Some(&cursor), Some(epoch), 8).await;
    assert_eq!(
        closed["changes"],
        json!([{"seq": closed["changes"][0]["seq"].clone(), "sessionId":"1"}])
    );
    f.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn slow_writer_allocates_at_commit_and_rollback_never_burns_a_cursor() {
    let f = Fixture::new().await;
    f.catalog(&["1", "2", "3", "4"]).await;
    let late = f.uncommitted_head("1").await;
    let first = f.uncommitted_head("2").await;
    timeout(Duration::from_secs(5), first.commit())
        .await
        .expect("an open Session write must not hold the counter")
        .unwrap();
    assert_eq!(
        f.page(Some("1"), None, 4).await["changes"],
        json!([{"seq":"2","sessionId":"2"}])
    );
    late.commit().await.unwrap();
    assert_eq!(
        f.page(Some("2"), None, 4).await["changes"],
        json!([{"seq":"3","sessionId":"1"}])
    );

    let doomed = f.uncommitted_head("3").await;
    doomed
        .execute_unprepared("SET CONSTRAINTS ALL IMMEDIATE")
        .await
        .unwrap();
    assert_eq!(f.page(None, None, 1).await["cursor"], "3");
    let other_team = f.store.create_team(&f.owner, "Other").await.unwrap();
    let (other, _) = f
        .store
        .enroll(
            &f.owner,
            &other_team.id,
            "Other registration",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &f.identity,
        )
        .await
        .unwrap();
    assert_eq!(other.machine_id, f.auth.machine.machine_id);
    timeout(
        Duration::from_secs(5),
        f.store
            .save_catalog(&other.id, "1", json!({"sessionIds":[]}), json!({})),
    )
    .await
    .expect("an unrelated Team registration must have a separate counter")
    .unwrap();
    let marks = f
        .store
        .sync_watermarks(&f.owner, &other_team.id)
        .await
        .unwrap();
    assert_eq!(marks["machines"][0]["cursor"], "1");
    assert_ne!(
        marks["machines"][0]["epoch"],
        f.page(None, None, 1).await["epoch"]
    );
    doomed.rollback().await.unwrap();
    f.uncommitted_head("4").await.commit().await.unwrap();
    assert_eq!(
        f.page(Some("3"), None, 4).await["changes"],
        json!([{"seq":"4","sessionId":"4"}])
    );
    f.store.revoke_machine(&f.owner, &f.machine).await.unwrap();
    assert_eq!(
        f.store
            .sync_watermarks(&f.owner, &f.auth.machine.team_id)
            .await
            .unwrap(),
        json!({"machines":[]})
    );
    assert!(matches!(
        f.store
            .sync_changes(
                &f.owner,
                &f.auth.machine.team_id,
                &other.machine_id,
                None,
                None,
                1
            )
            .await,
        Err(Error::NotFound)
    ));
    f.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn roster_and_watermark_reads_ignore_history_and_do_not_record_heartbeats() {
    let f = Fixture::new().await;
    let team = &f.auth.machine.team_id;
    for _ in 0..2 {
        f.store.machine_seen(&f.machine).await.unwrap();
        f.store
            .set_machine_capabilities(&f.machine, json!({"superAgent":true}))
            .await
            .unwrap();
    }
    f.catalog(&["1"]).await;
    let node = uuid::Uuid::new_v4().to_string();
    f.store.register_node(&node).await.unwrap();
    f.store
        .claim_machine_route(&f.machine, &node, "test")
        .await
        .unwrap();
    let lock = f.store.database().begin().await.unwrap();
    lock.execute_unprepared(
        "LOCK TABLE cp_catalogs, cp_sessions, cp_session_heads, cp_commands, cp_events, cp_sync_changes IN ACCESS EXCLUSIVE MODE"
    ).await.unwrap();
    let (marks, baseline) = timeout(Duration::from_secs(5), async {
        let marks = f.store.sync_watermarks(&f.owner, team).await.unwrap();
        (marks, f.page(None, None, 1).await)
    })
    .await
    .expect("a watermark read must not open bodies or the journal");
    lock.rollback().await.unwrap();
    let machine = &marks["machines"][0];
    assert_eq!(machine["cursor"], "2");
    assert_eq!(machine["rosterSeq"], "1");
    assert_eq!(machine["online"], true);
    assert_eq!(machine["epoch"], baseline["epoch"]);
    assert_eq!(baseline["cursor"], machine["cursor"]);
    f.store.release_node(&node).await.unwrap();
    let offline = f.store.sync_watermarks(&f.owner, team).await.unwrap();
    assert_eq!(offline["machines"][0]["online"], false);
    assert_eq!(offline["machines"][0]["cursor"], "2");
    f.store
        .database()
        .execute_unprepared(
            "UPDATE cp_sync_changes SET recorded_at = clock_timestamp() +
          CASE WHEN seq = 1 THEN interval '1 hour' ELSE interval '-1 minute' END",
        )
        .await
        .unwrap();
    let page = f
        .store
        .sync_changes(
            &f.owner,
            team,
            &f.auth.machine.machine_id,
            Some("0"),
            None,
            2,
        )
        .await
        .unwrap();
    assert_eq!(page["changes"][0]["ageMs"], 0);
    assert!(page["changes"][1]["ageMs"].as_u64().unwrap() >= 60_000);
    f.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn retained_suffix_stays_pageable_after_compaction() {
    let f = Fixture::new().await;
    f.store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "INSERT INTO cp_session_heads(registration_id, session_id, seq, summary)
         SELECT $1, id::text, 1, '{}' FROM generate_series(1,4224) id",
            [f.machine.parse::<i64>().unwrap().into()],
        ))
        .await
        .unwrap();
    assert_eq!(f.page(Some("127"), None, 1).await["reset"], true);
    let page = f.page(Some("128"), None, 256).await;
    assert_eq!(page["changes"].as_array().unwrap().len(), 256);
    assert_eq!(page["cursor"], "4224");
    assert_eq!(page["through"], "384");
    assert_eq!(page["changes"][0]["seq"], "129");
    f.close().await;
}
