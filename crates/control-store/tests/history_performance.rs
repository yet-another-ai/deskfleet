//! PostgreSQL behavior of batched history ingestion and bounded summary reads.
use deskfleet_control_store::{ControlStore, Error};
use sea_orm::{
    ConnectionTrait, Database, DatabaseConnection, DbBackend, Statement, TransactionTrait,
};
use serde_json::{Value, json};

#[path = "history_performance/contention.rs"]
mod contention;
#[path = "history_performance/metadata.rs"]
mod metadata;
#[path = "history_performance/retention.rs"]
mod retention;
#[path = "history_performance/sidebar.rs"]
mod sidebar;
#[path = "../../store/tests/support/sql_meter.rs"]
mod sql_meter;
#[path = "history_performance/sync_changes.rs"]
mod sync_changes;
#[path = "history_performance/viewer.rs"]
mod viewer;

#[path = "history_performance/cleanup.rs"]
mod cleanup;
#[path = "history_performance/cleanup_operations.rs"]
mod cleanup_operations;
#[path = "history_performance/purge.rs"]
mod purge;

struct Fixture {
    store: ControlStore,
    database: DatabaseConnection,
    schema: String,
    machine: String,
    owner: String,
    identity: String,
    auth: deskfleet_control_store::MachineAuth,
    catalog_revision: std::sync::atomic::AtomicI64,
}

impl Fixture {
    async fn new() -> Self {
        let url = std::env::var("TEST_DATABASE_URL").expect("set TEST_DATABASE_URL");
        let database = Database::connect(&url).await.unwrap();
        let schema = format!("history_perf_{}", uuid::Uuid::new_v4().simple());
        database
            .execute_unprepared(&format!("CREATE SCHEMA {schema}"))
            .await
            .unwrap();
        let separator = if url.contains('?') { '&' } else { '?' };
        let store =
            ControlStore::connect(&format!("{url}{separator}options=-csearch_path%3D{schema}"))
                .await
                .unwrap();
        let user = store
            .verified_user("owner@fixture.test", "Owner")
            .await
            .unwrap();
        let team = store.create_team(&user.id, "Team").await.unwrap();
        let identity = deskfleet_control_store::secret();
        let (machine, token) = store
            .enroll(
                &user.id,
                &team.id,
                "Machine",
                &uuid::Uuid::new_v4().to_string(),
                "1",
                json!({}),
                &identity,
            )
            .await
            .unwrap();
        let auth = store.authenticate_machine(&token).await.unwrap();
        Self {
            store,
            database,
            schema,
            machine: machine.id,
            owner: user.id,
            identity,
            auth,
            catalog_revision: std::sync::atomic::AtomicI64::new(1),
        }
    }

    async fn close(self) {
        self.store.close().await.unwrap();
        self.database
            .execute_unprepared(&format!("DROP SCHEMA {} CASCADE", self.schema))
            .await
            .unwrap();
        self.database.close().await.unwrap();
    }

    async fn catalog(&self, session_ids: &[&str]) {
        self.store
            .save_catalog(
                &self.machine,
                &self
                    .catalog_revision
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                    .to_string(),
                json!({"machineId":"1","workspaces":[],"sessions":[],"sessionIds":session_ids}),
                json!({"providers":[]}),
            )
            .await
            .unwrap();
    }
}

fn snapshot(id: &str, seq: &str, archive: &str) -> Value {
    json!({"session":{"id":id,"workspaceId":"1","title":"Task","lifecycle":"ready","lastEventSeq":seq,"archiveState":archive},"runs":[],"inputs":[],"turns":[],"permissions":[],"elicitations":[]})
}

fn event(seq: &str) -> Value {
    json!({"sessionId":"1","seq":seq,"kind":"acp","payload":{"text":format!("event {seq}")}})
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn sidebar_progress_cannot_ack_or_resurrect_history() {
    let f = Fixture::new().await;
    f.catalog(&["1", "2"]).await;
    assert!(
        !f.store
            .save_machine_catalog(&f.auth, "1", json!({"sessionIds":[]}), json!({}))
            .await
            .unwrap()
    );
    let store = &f.store;
    let head = |id: &str, seq: &str| json!({"session":snapshot(id,seq,"active")["session"],"turns":[{"id":"6","state":"running"}],"permissions":[],"elicitations":[]});
    let accepted = store
        .publish_session_heads(
            &f.auth,
            vec![head("1", "4"), head("2", "1"), head("3", "1")],
        )
        .await
        .unwrap();
    assert_eq!(accepted, ["1", "2"]);
    assert!(store.history_progress(&f.auth).await.unwrap().is_empty());
    assert_eq!(
        store.session_summary(&f.machine, "1").await.unwrap()["sessions"],
        json!([])
    );
    store
        .publish_session_heads(&f.auth, vec![head("1", "2")])
        .await
        .unwrap();
    let list = store
        .sidebar_sessions(&f.machine, None, 0, 1, "active")
        .await
        .unwrap();
    assert_eq!(list["sessions"], json!([head("1", "4")]));
    assert_eq!(list["nextCursor"], "1");
    let upload =
        |v: Value| serde_json::from_value::<deskfleet_control_store::HistoryUpload>(v).unwrap();
    store.sync_machine_history(&f.auth,upload(json!({"sessionId":"1","snapshot":snapshot("1","3","active"),"events":[event("1")]}))).await.unwrap();
    assert_eq!(
        store.history_progress(&f.auth).await.unwrap(),
        [json!({"sessionId":"1","lastEventSeq":"1","snapshotSeq":"3","receiptRevision":null})]
    );
    let last =
        json!({"sessionId":"1","snapshotSeq":"3","events":[event("2")],"receiptRevision":"7"});
    for _ in 0..2 {
        store
            .sync_machine_history(&f.auth, upload(last.clone()))
            .await
            .unwrap();
    }
    assert_eq!(
        store.history_progress(&f.auth).await.unwrap(),
        [json!({"sessionId":"1","lastEventSeq":"2","snapshotSeq":"3","receiptRevision":"7"})]
    );
    let one = store
        .sidebar_sessions(&f.machine, Some("1"), 0, 10, "all")
        .await
        .unwrap();
    assert_eq!(one["sessions"], json!([head("1", "4")]));
    for (revision, status, more) in [("9", "completed", true), ("8", "accepted", false)] {
        store.sync_machine_history(&f.auth,upload(json!({"sessionId":"1","snapshotSeq":"3","events":[],"receiptRevision":revision,"moreCommands":more,"commands":[command("12",status)]}))).await.unwrap();
    }
    assert_eq!(
        store.history_progress(&f.auth).await.unwrap()[0]["receiptRevision"],
        "7"
    );
    assert_eq!(
        store
            .command_by_operation(&f.machine, "op-12")
            .await
            .unwrap(),
        command("12", "completed")
    );
    store.sync_machine_history(&f.auth,upload(json!({"sessionId":"1","snapshotSeq":"3","events":[],"receiptRevision":"9","commands":[command("13","accepted")]}))).await.unwrap();
    assert_eq!(
        store.history_progress(&f.auth).await.unwrap()[0]["receiptRevision"],
        "9"
    );
    store
        .sync_history(
            &f.machine,
            "1",
            snapshot("1", "4", "active"),
            vec![event("3"), event("4")],
            vec![],
        )
        .await
        .unwrap();
    assert_eq!(
        store
            .sidebar_sessions(&f.machine, Some("1"), 0, 10, "all")
            .await
            .unwrap()["sessions"][0]["turns"],
        json!([])
    );
    f.catalog(&[]).await;
    assert!(
        store
            .publish_session_heads(&f.auth, vec![head("1", "5"), head("2", "2")])
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        store
            .sidebar_sessions(&f.machine, None, 0, 10, "all")
            .await
            .unwrap()["sessions"],
        json!([])
    );
    f.close().await;
}

fn terminal_event(seq: &str, data: &str) -> Value {
    json!({
        "sessionId":"1",
        "seq":seq,
        "kind":"acp",
        "runGeneration":1,
        "payload":{
            "sessionId":"provider",
            "update":{
                "sessionUpdate":"tool_call_update",
                "toolCallId":"terminal-1",
                "_meta":{"terminal_output_delta":{"data":data}}
            }
        }
    })
}

fn command(id: &str, status: &str) -> Value {
    json!({"id":id,"sessionId":"1","operationId":format!("op-{id}"),"isCanonical":true,"status":status})
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn event_pages_keep_their_watermark_consistent_with_concurrent_sync() {
    use std::time::Duration;

    let fixture = Fixture::new().await;
    let (store, machine) = (&fixture.store, &fixture.machine);
    store
        .sync_history(
            machine,
            "1",
            snapshot("1", "1", "active"),
            vec![event("1")],
            vec![],
        )
        .await
        .unwrap();

    // Pause the event read while a sync transaction publishes its next event
    // and watermark together. Separate SELECTs can observe different commits.
    let writer = store.database().begin().await.unwrap();
    writer
        .execute_unprepared("LOCK TABLE cp_events IN ACCESS EXCLUSIVE MODE")
        .await
        .unwrap();
    let blocker: i32 = writer
        .query_one_raw(Statement::from_string(
            DbBackend::Postgres,
            "SELECT pg_backend_pid() AS pid",
        ))
        .await
        .unwrap()
        .unwrap()
        .try_get("", "pid")
        .unwrap();
    writer
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "INSERT INTO cp_events(registration_id,session_id,seq,record) VALUES($1,'1',2,$2)",
            vec![machine.parse::<i64>().unwrap().into(), event("2").into()],
        ))
        .await
        .unwrap();
    writer
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "UPDATE cp_sessions SET event_seq=2 WHERE registration_id=$1 AND session_id='1'",
            vec![machine.parse::<i64>().unwrap().into()],
        ))
        .await
        .unwrap();
    let reader = {
        let store = store.clone();
        let machine = machine.clone();
        tokio::spawn(async move { store.events(&machine, "1", 0, 10).await })
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let waiting = store
                .database()
                .query_one_raw(Statement::from_sql_and_values(
                    DbBackend::Postgres,
                    "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
                    vec![blocker.into()],
                ))
                .await
                .unwrap();
            if waiting.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("reader reached the event table lock");
    writer.commit().await.unwrap();
    let page = reader.await.unwrap().unwrap();
    assert_eq!(
        page["events"].as_array().unwrap().last().unwrap()["seq"],
        page["lastEventSeq"],
        "an untruncated event page and its watermark must share a database snapshot"
    );

    let page = store.events(machine, "1", 0, 1).await.unwrap();
    assert_eq!(page["events"], json!([event("1")]));
    assert_eq!(page["lastEventSeq"], "2");
    assert_eq!(
        store.events(machine, "1", 2, 10).await.unwrap(),
        json!({"events":[],"lastEventSeq":"2"})
    );
    assert!(matches!(
        store.events(machine, "2", 0, 10).await,
        Err(Error::NotFound)
    ));
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn history_pages_require_the_snapshot_and_commit_ordered_events_atomically() {
    let fixture = Fixture::new().await;
    let (store, machine) = (&fixture.store, &fixture.machine);
    assert!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("8".into()),
                vec![event("1")],
                vec![]
            )
            .await
            .is_err()
    );
    assert_eq!(
        store
            .sync_history(
                machine,
                "1",
                snapshot("1", "8", "active"),
                vec![event("1")],
                vec![]
            )
            .await
            .unwrap(),
        "1"
    );
    let stored = store.session_snapshot(machine, "1").await.unwrap();
    assert_eq!(stored["snapshot"]["session"]["lastEventSeq"], "8");
    assert_eq!(
        stored["lastEventSeq"], "1",
        "event ACK does not advance to the snapshot's future watermark"
    );
    assert_eq!(
        store.events(machine, "1", 0, 10).await.unwrap()["lastEventSeq"],
        "1"
    );
    assert!(matches!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("9".into()),
                vec![event("2")],
                vec![]
            )
            .await,
        Err(Error::HistoryBaseMissing)
    ));
    for events in [vec![event("3")], vec![event("3"), event("2")]] {
        assert!(matches!(
            store
                .sync_history_batch(machine, "1", None, Some("8".into()), events, vec![])
                .await,
            Err(Error::Conflict(_))
        ));
    }
    assert_eq!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("8".into()),
                vec![event("2"), event("2"), event("1")],
                vec![]
            )
            .await
            .unwrap(),
        "2"
    );
    let mut conflicting = event("1");
    conflicting["payload"] = json!({"text":"changed"});
    assert!(matches!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("8".into()),
                vec![event("3"), conflicting],
                vec![]
            )
            .await,
        Err(Error::Conflict(_))
    ));
    let mut duplicate = event("3");
    duplicate["payload"] = json!({"text":"different duplicate"});
    assert!(matches!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("8".into()),
                vec![event("3"), duplicate],
                vec![]
            )
            .await,
        Err(Error::Conflict(_))
    ));
    // Command validation occurs after event insertion, so this exercises actual
    // transaction rollback rather than only rejecting an invalid input upfront.
    assert!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("8".into()),
                vec![event("3")],
                vec![command("invalid", "accepted")]
            )
            .await
            .is_err()
    );
    let page = store.events(machine, "1", 0, 10).await.unwrap();
    assert_eq!(page["events"], json!([event("1"), event("2")]));
    assert_eq!(page["lastEventSeq"], "2");
    let remaining = (3..=8).map(|seq| event(&seq.to_string())).collect();
    assert_eq!(
        store
            .sync_history_batch(machine, "1", None, Some("8".into()), remaining, vec![])
            .await
            .unwrap(),
        "8"
    );
    assert_eq!(
        store.events(machine, "1", 6, 2).await.unwrap(),
        json!({"events":[event("7"),event("8")],"lastEventSeq":"8"})
    );
    assert_eq!(
        store.session_snapshot(machine, "1").await.unwrap()["snapshot"],
        snapshot("1", "8", "active")
    );
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn preview_reads_a_bounded_suffix_without_shortening_the_original() {
    let fixture = Fixture::new().await;
    let (store, machine) = (&fixture.store, &fixture.machine);
    let big = terminal_event("2", &"x".repeat(300_000));
    let last = terminal_event("3", "tail\0");
    let events = vec![event("1"), big, last.clone()];
    store
        .sync_history(
            machine,
            "1",
            snapshot("1", "3", "active"),
            events.clone(),
            vec![],
        )
        .await
        .unwrap();
    assert_eq!(
        store.preview_events(machine, "1", 0, 3).await.unwrap(),
        json!({"events":[last], "lastEventSeq":"3"})
    );
    assert_eq!(
        store.preview_events(machine, "1", 0, 2).await.unwrap()["events"],
        json!([])
    );
    let prefix = store
        .viewer_events(machine, "1", 0, 3, 0, false)
        .await
        .unwrap();
    assert_eq!(prefix["events"], json!([events[0]]));
    let suffix = store
        .viewer_events(machine, "1", 0, 3, 0, true)
        .await
        .unwrap();
    assert_eq!(suffix["events"], json!([last]));
    let part = store
        .viewer_events(machine, "1", 1, 1, 1, false)
        .await
        .unwrap();
    assert_eq!(part["events"][0]["seq"], "2");
    assert_eq!(
        part["events"][0]["historyPart"],
        json!({"index":1,"count":10})
    );
    assert!(part.to_string().len() < 34_000);
    assert_eq!(
        part["events"][0]["payload"]["update"]["toolCallId"],
        "terminal-1"
    );
    assert_eq!(
        store.events(machine, "1", 0, 3).await.unwrap()["events"],
        json!(events)
    );
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires PostgreSQL"]
async fn nul_terminal_events_round_trip_and_retry_without_stalling_history() {
    let fixture = Fixture::new().await;
    let (store, machine) = (&fixture.store, &fixture.machine);
    let initial = event("1");
    let output = "U\0tf\0\r\n中文 😀 \u{1b}[31m \\u0000 \u{fffd}";
    let terminal = terminal_event("2", output);
    let later = terminal_event("3", "next\0output");
    let literal = terminal_event("4", "literal \\u0000 and 中文 😀");
    let safe_snapshot = snapshot("1", "5", "active");
    assert_eq!(
        store
            .sync_history(
                machine,
                "1",
                safe_snapshot.clone(),
                vec![initial.clone()],
                vec![]
            )
            .await
            .unwrap(),
        "1"
    );
    assert_eq!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("5".into()),
                vec![terminal.clone()],
                vec![]
            )
            .await
            .unwrap(),
        "2"
    );
    assert_eq!(
        store.events(machine, "1", 0, 1).await.unwrap(),
        json!({"events":[initial],"lastEventSeq":"2"})
    );
    assert_eq!(
        store.events(machine, "1", 1, 1).await.unwrap(),
        json!({"events":[terminal],"lastEventSeq":"2"})
    );

    // A retried page compares the original values, including repeated events.
    assert_eq!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("5".into()),
                vec![initial.clone(), terminal.clone(), terminal.clone()],
                vec![]
            )
            .await
            .unwrap(),
        "2"
    );
    let changed = terminal_event("2", &output.replace('\0', "\u{fffd}"));
    assert!(matches!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("5".into()),
                vec![later.clone(), changed],
                vec![]
            )
            .await,
        Err(Error::Conflict(_))
    ));
    assert!(matches!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("5".into()),
                vec![later.clone(), event("5")],
                vec![]
            )
            .await,
        Err(Error::Conflict(_))
    ));
    // Invalid command IDs are rejected after the NUL event's insert, so this
    // also checks that the original record rolls back with its event watermark.
    assert!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("5".into()),
                vec![later.clone()],
                vec![command("invalid", "accepted")]
            )
            .await
            .is_err()
    );
    assert_eq!(
        store.events(machine, "1", 2, 10).await.unwrap(),
        json!({"events":[],"lastEventSeq":"2"})
    );
    assert_eq!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("5".into()),
                vec![later.clone(), literal.clone(), event("5")],
                vec![]
            )
            .await
            .unwrap(),
        "5"
    );
    assert_eq!(
        store.events(machine, "1", 0, 10).await.unwrap(),
        json!({"events":[initial,terminal,later,literal,event("5")],"lastEventSeq":"5"})
    );
    assert_eq!(
        store.events(machine, "1", 2, 2).await.unwrap(),
        json!({"events":[later,literal],"lastEventSeq":"5"})
    );
    assert_eq!(
        store.session_snapshot(machine, "1").await.unwrap()["snapshot"],
        safe_snapshot
    );
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn original_event_migration_preserves_existing_history() {
    let fixture = Fixture::new().await;
    let (store, machine) = (&fixture.store, &fixture.machine);
    store
        .sync_history(
            machine,
            "1",
            snapshot("1", "2", "active"),
            vec![event("1")],
            vec![],
        )
        .await
        .unwrap();
    store
        .database()
        .execute_unprepared(
            "ALTER TABLE cp_events DROP COLUMN record_original; DELETE FROM cp_migrations WHERE version=26",
        )
        .await
        .unwrap();
    deskfleet_control_store::schema::migrate(store.database())
        .await
        .unwrap();
    deskfleet_control_store::schema::migrate(store.database())
        .await
        .unwrap();
    assert_eq!(
        store.events(machine, "1", 0, 10).await.unwrap(),
        json!({"events":[event("1")],"lastEventSeq":"1"})
    );
    let terminal = terminal_event("2", "after upgrade\0");
    assert_eq!(
        store
            .sync_history_batch(
                machine,
                "1",
                None,
                Some("2".into()),
                vec![event("1"), terminal.clone()],
                vec![]
            )
            .await
            .unwrap(),
        "2"
    );
    assert_eq!(
        store.events(machine, "1", 0, 10).await.unwrap(),
        json!({"events":[event("1"),terminal],"lastEventSeq":"2"})
    );
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn command_batches_keep_last_duplicate_and_ignore_stale_snapshots() {
    let fixture = Fixture::new().await;
    let (store, machine) = (&fixture.store, &fixture.machine);
    let current = snapshot("1", "2", "active");
    store
        .sync_history(
            machine,
            "1",
            current.clone(),
            vec![event("1"), event("2")],
            vec![
                command("10", "accepted"),
                command("2", "accepted"),
                command("10", "completed"),
            ],
        )
        .await
        .unwrap();
    assert_eq!(
        store.commands(machine, "1", 0, 1).await.unwrap(),
        json!({"commands":[command("2","accepted")],"nextCursor":"2"})
    );
    assert_eq!(
        store.commands(machine, "1", 2, 10).await.unwrap(),
        json!({"commands":[command("10","completed")]})
    );
    assert_eq!(
        store.command_by_operation(machine, "op-10").await.unwrap(),
        command("10", "completed")
    );
    let query = Statement::from_sql_and_values(
        DbBackend::Postgres,
        "SELECT xmin::text AS revision FROM cp_commands WHERE registration_id=$1 AND command_id='10'",
        vec![machine.parse::<i64>().unwrap().into()],
    );
    let before: String = store
        .database()
        .query_one_raw(query.clone())
        .await
        .unwrap()
        .unwrap()
        .try_get("", "revision")
        .unwrap();
    store
        .sync_history(
            machine,
            "1",
            current.clone(),
            vec![event("1"), event("2")],
            vec![command("10", "completed")],
        )
        .await
        .unwrap();
    let after: String = store
        .database()
        .query_one_raw(query)
        .await
        .unwrap()
        .unwrap()
        .try_get("", "revision")
        .unwrap();
    assert_eq!(
        before, after,
        "identical receipts do not create new row versions"
    );
    assert_eq!(
        store
            .sync_history(
                machine,
                "1",
                snapshot("1", "1", "archived"),
                vec![event("1")],
                vec![command("10", "accepted")]
            )
            .await
            .unwrap(),
        "2"
    );
    assert_eq!(
        store.session_snapshot(machine, "1").await.unwrap()["snapshot"],
        current
    );
    assert_eq!(
        store.command_by_operation(machine, "op-10").await.unwrap(),
        command("10", "completed")
    );
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn numeric_pages_return_only_notification_and_sidebar_summary_fields() {
    let fixture = Fixture::new().await;
    let (store, machine) = (&fixture.store, &fixture.machine);
    fixture.catalog(&["1", "2", "9", "10", "11", "100"]).await;
    for (id, archive) in [
        ("1", "active"),
        ("2", "archived"),
        ("9", "active"),
        ("10", "archived"),
        ("11", "archiving"),
        ("100", "active"),
    ] {
        store
            .sync_history(machine, id, snapshot(id, "0", archive), vec![], vec![])
            .await
            .unwrap();
    }
    let page = store.sessions(machine, 2, 2, "all").await.unwrap();
    assert_eq!(
        page["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["session"]["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["9", "10"]
    );
    assert_eq!(page["nextCursor"], "10");
    let page = store.sessions(machine, 1, 1, "active").await.unwrap();
    assert_eq!(page["sessions"][0]["session"]["id"], "9");
    assert_eq!(page["nextCursor"], "9");
    let page = store.sessions(machine, 9, 1, "active").await.unwrap();
    assert_eq!(page["sessions"][0]["session"]["id"], "100");
    assert!(page.get("nextCursor").is_none());
    let mut detailed = snapshot("1", "3", "active");
    let large = "conversation and tool content ".repeat(4000);
    detailed["runs"] = json!([{"id":"run","record":large}]);
    detailed["inputs"] = json!([{"id":"input","text":large}]);
    detailed["turns"] = json!([
        {"id":"completed","state":"completed","endedAt":"2026-10-28T00:00:00Z","messages":large},
        {"id":"without-time","state":"completed","messages":large},
        {"id":"running","state":"running","messages":large},
        {"id":"starting","state":"starting","messages":large},
        {"id":"cancelling","state":"cancelling","messages":large}
    ]);
    detailed["permissions"] = json!([{"id":"permission","state":"pending","createdAt":"2026-10-28T00:00:01Z","params":large}]);
    detailed["elicitations"] = json!([{"id":"elicitation","state":"pending","createdAt":"2026-10-28T00:00:02Z","schema":large}]);
    store
        .sync_history(machine, "1", detailed.clone(), vec![event("1")], vec![])
        .await
        .unwrap();
    let summary = store.session_summary(machine, "1").await.unwrap()["sessions"][0].clone();
    assert_eq!(summary["session"], detailed["session"]);
    assert_eq!(
        summary["turns"],
        json!([{"id":"completed","state":"completed","endedAt":"2026-10-28T00:00:00Z"},{"id":"without-time","state":"completed"},{"id":"running","state":"running"},{"id":"starting","state":"starting"},{"id":"cancelling","state":"cancelling"}])
    );
    assert_eq!(
        summary["permissions"],
        json!([{"id":"permission","state":"pending","createdAt":"2026-10-28T00:00:01Z"}])
    );
    assert_eq!(
        summary["elicitations"],
        json!([{"id":"elicitation","state":"pending","createdAt":"2026-10-28T00:00:02Z"}])
    );
    assert!(summary.get("inputs").is_none() && summary.get("runs").is_none());
    assert!(summary.to_string().len() < 1000);
    // Simulate an existing database whose stored summaries predate activity.
    let tx = fixture.database.begin().await.unwrap();
    tx.execute_unprepared(&format!("SET LOCAL search_path TO {}", fixture.schema))
        .await
        .unwrap();
    let legacy = include_str!("../src/history_performance.sql")
        .split("ALTER TABLE")
        .next()
        .unwrap()
        .replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION");
    tx.execute_unprepared(&legacy).await.unwrap();
    tx.execute_unprepared("UPDATE cp_sessions SET snapshot = snapshot")
        .await
        .unwrap();
    tx.execute_unprepared(include_str!("../src/session_activity.sql"))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(
        store.session_summary(machine, "1").await.unwrap()["sessions"][0],
        summary
    );

    assert_eq!(
        store.sessions(machine, 0, 1, "all").await.unwrap()["sessions"][0],
        summary
    );
    assert_eq!(
        store.session_snapshot(machine, "1").await.unwrap()["snapshot"],
        detailed
    );
    assert_eq!(
        store.events(machine, "1", 0, 10).await.unwrap()["lastEventSeq"],
        "1"
    );

    // Generic prepared plans must retain indexable archive and numeric keys.
    let tx = store.database().begin().await.unwrap();
    tx.execute_unprepared(
        "SET LOCAL plan_cache_mode=force_generic_plan; SET LOCAL enable_seqscan=off",
    )
    .await
    .unwrap();
    tx.execute_unprepared("PREPARE history_all(bigint,bigint,bigint) AS SELECT summary FROM cp_sessions WHERE registration_id=$1 AND session_id::bigint>$2 AND (SELECT snapshot->'sessionIds' FROM cp_catalogs WHERE registration_id=$1) ? session_id ORDER BY session_id::bigint LIMIT $3; PREPARE history_archive(bigint,text,bigint,bigint) AS SELECT summary FROM cp_sessions WHERE registration_id=$1 AND summary#>>'{session,archiveState}'=$2 AND session_id::bigint>$3 AND (SELECT snapshot->'sessionIds' FROM cp_catalogs WHERE registration_id=$1) ? session_id ORDER BY session_id::bigint LIMIT $4; PREPARE history_commands(bigint,text,bigint,bigint) AS SELECT record FROM cp_commands WHERE registration_id=$1 AND record->>'sessionId'=$2 AND command_id::bigint>$3 ORDER BY command_id::bigint LIMIT $4").await.unwrap();
    for (execute, index) in [
        (format!("history_all({machine},2,3)"), "cp_sessions_numeric"),
        (
            format!("history_archive({machine},'active',2,3)"),
            "cp_sessions_archive_numeric",
        ),
        (
            format!("history_commands({machine},'1',2,3)"),
            "cp_commands_session_numeric",
        ),
    ] {
        let plan: Value = tx
            .query_one_raw(Statement::from_string(
                DbBackend::Postgres,
                format!("EXPLAIN (FORMAT JSON) EXECUTE {execute}"),
            ))
            .await
            .unwrap()
            .unwrap()
            .try_get("", "QUERY PLAN")
            .unwrap();
        let plan = plan.to_string();
        assert!(plan.contains(index), "{plan}");
        assert!(!plan.contains("\"Node Type\":\"Sort\""), "{plan}");
    }
    tx.execute_unprepared(
        "DEALLOCATE history_all; DEALLOCATE history_archive; DEALLOCATE history_commands",
    )
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn deleted_sessions_stay_out_of_catalog_reads_when_old_history_is_uploaded() {
    let fixture = Fixture::new().await;
    let (store, machine) = (&fixture.store, &fixture.machine);
    fixture.catalog(&["1", "2", "3", "4"]).await;
    let deleted = snapshot("1", "1", "archived");
    store
        .sync_history(
            machine,
            "1",
            deleted.clone(),
            vec![event("1")],
            vec![command("10", "completed")],
        )
        .await
        .unwrap();
    for (id, archive) in [("2", "active"), ("3", "archived"), ("4", "archived")] {
        let mut current = snapshot(id, "0", archive);
        // Inventory comes from journal records, including machine Sessions and
        // failed provisioning that never created a Worktree.
        current["session"]
            .as_object_mut()
            .unwrap()
            .remove("workspaceId");
        if id == "2" {
            current["session"]["lifecycle"] = json!("provision_failed");
        }
        store
            .sync_history(machine, id, current, vec![], vec![])
            .await
            .unwrap();
    }
    assert_eq!(
        store.sessions(machine, 0, 1, "archived").await.unwrap()["sessions"][0]["session"]["id"],
        "1"
    );

    fixture.catalog(&["2", "3", "4"]).await;
    for replay_old_history in [false, true] {
        if replay_old_history {
            let replay = store
                .sync_history(
                    machine,
                    "1",
                    deleted.clone(),
                    vec![event("1")],
                    vec![command("10", "completed")],
                )
                .await;
            assert!(matches!(replay, Err(Error::NotFound)));
        }
        let page = store.sessions(machine, 0, 2, "all").await.unwrap();
        assert_eq!(page["sessions"][0]["session"]["id"], "2");
        assert_eq!(page["sessions"][1]["session"]["id"], "3");
        assert_eq!(page["nextCursor"], "3");
        let page = store.sessions(machine, 0, 1, "archived").await.unwrap();
        assert_eq!(page["sessions"][0]["session"]["id"], "3");
        assert_eq!(page["nextCursor"], "3");
        let last = store.sessions(machine, 3, 1, "archived").await.unwrap();
        assert_eq!(last["sessions"][0]["session"]["id"], "4");
        assert!(last.get("nextCursor").is_none());
        assert_eq!(
            store.session_summary(machine, "1").await.unwrap()["sessions"],
            json!([])
        );
        assert_eq!(
            store.session_summary(machine, "2").await.unwrap()["sessions"][0]["session"]["lifecycle"],
            "provision_failed"
        );
    }
    // Soft deletion hides content without physically erasing the retained rows.
    assert!(matches!(
        store.session_snapshot(machine, "1").await,
        Err(Error::NotFound)
    ));
    assert!(matches!(
        store.events(machine, "1", 0, 10).await,
        Err(Error::NotFound)
    ));
    assert!(matches!(
        store.command_by_operation(machine, "op-10").await,
        Err(Error::NotFound)
    ));
    assert_eq!(
        store.commands(machine, "1", 0, 10).await.unwrap()["commands"],
        json!([])
    );
    let retained = store.database().query_one_raw(Statement::from_string(DbBackend::Postgres,
        "SELECT (SELECT count(*) FROM cp_events WHERE session_id='1') AS events, (SELECT count(*) FROM cp_commands) AS commands, deleted_at FROM cp_sessions WHERE session_id='1'"))
        .await.unwrap().unwrap();
    assert_eq!(retained.try_get::<i64>("", "events").unwrap(), 1);
    assert_eq!(retained.try_get::<i64>("", "commands").unwrap(), 1);
    assert!(
        retained
            .try_get::<Option<i64>>("", "deleted_at")
            .unwrap()
            .is_some()
    );
    fixture.catalog(&[]).await;
    assert_eq!(
        store.sessions(machine, 0, 10, "all").await.unwrap()["sessions"],
        json!([])
    );
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn credential_notifications_deduplicate_across_sync_transactions() {
    let f = Fixture::new().await;
    f.catalog(&["1"]).await;
    let mut snap = snapshot("1", "3", "active");
    snap["inputs"] = json!([{"author":{"kind":"user","userId":"1"}}]);
    let mut first = Some(snap);
    for (seq, request_id, expected) in [
        ("1", "pending-a", 1),
        ("2", "pending-a", 0),
        ("3", "retry-b", 1),
    ] {
        let question = json!({"sessionId":"1","seq":seq,"kind":"elicitation","payload":{
            "id":seq, "state":"pending","request":{"_meta":{"deskfleet":{"credentialRequest":{
                "program":"ssh","requestId":request_id
            }}}}
        }});
        let (_, notices) = f
            .store
            .sync_history_batch_with_notifications(
                &f.machine,
                "1",
                first.take(),
                (seq != "1").then(|| "3".to_owned()),
                vec![question],
                vec![],
            )
            .await
            .unwrap();
        assert_eq!(notices.len(), expected, "seq {seq}");
        if let Some(notice) = notices.first() {
            assert_eq!(notice.user_ids, ["1"]);
        }
    }
    f.close().await;
}
