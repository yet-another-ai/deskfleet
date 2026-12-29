//! Run explicitly against PostgreSQL: TEST_DATABASE_URL=postgres://... cargo test
//! -p deskfleet-control-store --test postgres -- --ignored.
use deskfleet_control_store::{ControlStore, Error, now_ms, timestamp};
use deskfleet_protocol::control::{PeerActor, PeerAuthorization, PeerTarget};
use serde_json::{Value, json};

fn usage_counts(value: Value) -> Value {
    json!({"relayedBytes":value["relayedBytes"],"activeSessionCount":value["activeSessionCount"],"memberCount":value["memberCount"]})
}

fn snapshot(id: &str, seq: &str) -> Value {
    json!({"session":{"id":id,"workspaceId":"1","lastEventSeq":seq,"archiveState":"active"},"runs":[],"inputs":[],"turns":[],"permissions":[],"elicitations":[]})
}
fn event(id: &str, seq: &str) -> Value {
    json!({"sessionId":id,"seq":seq,"kind":"acp","payload":{"text":format!("event {seq}")}})
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn postgres_roles_tokens_replication_and_revocation() {
    let url = std::env::var("TEST_DATABASE_URL").expect("set TEST_DATABASE_URL to PostgreSQL");
    let store = ControlStore::connect(&url).await.unwrap();
    assert!(ControlStore::connect("sqlite::memory:").await.is_err());
    let issuer = format!("https://fixture/{}", uuid::Uuid::new_v4());
    let admin = store
        .verified_user("owner@example.test", "Owner")
        .await
        .unwrap();
    let member = store
        .verified_user("member@example.test", "Member")
        .await
        .unwrap();
    let outsider = store
        .verified_user(
            &format!(
                "outsider-{}@fixture.test",
                issuer.rsplit('/').next().unwrap()
            ),
            "Outsider",
        )
        .await
        .unwrap();
    let team = store.create_team(&admin.id, "First team").await.unwrap();
    assert!(matches!(
        store
            .change_member(&admin.id, &team.id, &admin.id, None)
            .await,
        Err(Error::Conflict(_))
    ));
    assert!(matches!(
        store.team_role(&outsider.id, &team.id).await,
        Err(Error::Forbidden)
    ));
    let invite = store
        .invite(&admin.id, &team.id, "member@example.test", "member")
        .await
        .unwrap();
    assert!(matches!(
        store
            .accept_invite(&outsider.id, invite["token"].as_str().unwrap())
            .await,
        Err(Error::Forbidden)
    ));
    store
        .accept_invite(&member.id, invite["token"].as_str().unwrap())
        .await
        .unwrap();
    assert!(
        store
            .accept_invite(&member.id, invite["token"].as_str().unwrap())
            .await
            .is_err()
    );
    assert!(matches!(
        store.require_admin(&member.id, &team.id).await,
        Err(Error::Forbidden)
    ));
    let session = store.new_session(&member.id).await.unwrap();
    let token = session["token"].as_str().unwrap();
    let auth = store.authenticate(token).await.unwrap();
    let (machine, machine_token) = store
        .enroll(
            &member.id,
            &team.id,
            "Worker",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &deskfleet_control_store::secret(),
        )
        .await
        .unwrap();
    assert_eq!(
        store
            .authenticate_machine(&machine_token)
            .await
            .unwrap()
            .machine
            .id,
        machine.id
    );
    assert!(
        store
            .authorized_machine(&outsider.id, &machine.id)
            .await
            .is_err()
    );
    assert!(store.revoke_machine(&member.id, &machine.id).await.is_err());
    store
        .save_catalog(
            &machine.id,
            "1",
            json!({"machineId":"1","workspaces":[],"sessions":[],"sessionIds":["1","2","10"]}),
            json!({"providers":[]}),
        )
        .await
        .unwrap();
    assert_eq!(
        store.catalog(&machine.id).await.unwrap()["snapshot"]["machineId"],
        "1"
    );
    assert_eq!(store.sync_history(&machine.id,"1",snapshot("1","2"),vec![event("1","1")],vec![json!({"id":"1","sessionId":"1","operationId":"op","isCanonical":true,"status":"accepted"})]).await.unwrap(),"1");
    assert_eq!(
        store.session_snapshot(&machine.id, "1").await.unwrap()["snapshot"]["session"]["lastEventSeq"],
        "2"
    );
    assert!(
        store
            .sync_history(
                &machine.id,
                "1",
                snapshot("1", "4"),
                vec![event("1", "3")],
                vec![]
            )
            .await
            .is_err()
    );
    assert_eq!(store.sync_history(&machine.id,"1",snapshot("1","2"),vec![event("1","1"),event("1","2")],vec![json!({"id":"1","sessionId":"1","operationId":"op","isCanonical":true,"status":"completed"})]).await.unwrap(),"2");
    assert_eq!(store.sync_history(&machine.id,"1",snapshot("1","1"),vec![event("1","1")],vec![json!({"id":"1","sessionId":"1","operationId":"op","isCanonical":true,"status":"accepted"})]).await.unwrap(),"2");
    assert_eq!(
        store.command_by_operation(&machine.id, "op").await.unwrap()["status"],
        "completed"
    );
    let mut changed = event("1", "1");
    changed["payload"] = json!({"text":"changed"});
    assert!(
        store
            .sync_history(&machine.id, "1", snapshot("1", "2"), vec![changed], vec![])
            .await
            .is_err()
    );
    assert_eq!(
        store.events(&machine.id, "1", 0, 200).await.unwrap()["events"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    store
        .sync_history(&machine.id, "2", snapshot("2", "0"), vec![], vec![])
        .await
        .unwrap();
    let mut archived = snapshot("10", "0");
    archived["session"]["archiveState"] = json!("archived");
    store
        .sync_history(&machine.id, "10", archived, vec![], vec![])
        .await
        .unwrap();
    let first = store.sessions(&machine.id, 0, 2, "all").await.unwrap();
    assert_eq!(first["sessions"][0]["session"]["id"], "1");
    assert_eq!(first["sessions"][1]["session"]["id"], "2");
    assert_eq!(first["nextCursor"], "2");
    let last = store.sessions(&machine.id, 2, 2, "all").await.unwrap();
    assert_eq!(last["sessions"][0]["session"]["id"], "10");
    assert!(last.get("nextCursor").is_none());
    assert_eq!(
        store
            .sessions(&machine.id, 0, 200, "archived")
            .await
            .unwrap()["sessions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    store
        .sync_history(
            &machine.id,
            "1",
            snapshot("1", "2"),
            vec![],
            vec![
                json!({"id":"2","sessionId":"1"}),
                json!({"id":"10","sessionId":"1"}),
            ],
        )
        .await
        .unwrap();
    let commands = store.commands(&machine.id, "1", 0, 2).await.unwrap();
    assert_eq!(commands["commands"][1]["id"], "2");
    assert_eq!(commands["nextCursor"], "2");
    let commands = store.commands(&machine.id, "1", 2, 2).await.unwrap();
    assert_eq!(commands["commands"][0]["id"], "10");
    assert!(commands.get("nextCursor").is_none());
    assert!(store.sessions(&machine.id, 0, 1001, "all").await.is_err());
    let question = json!({
        "id": "30", "sessionId": "20", "runGeneration": 1,
        "request": {"mode": "form", "message": "Choose a scope"},
        "state": "cancelled", "response": {"action": "cancel"},
        "createdAt": "2026-10-25T00:00:00Z", "resolvedAt": "2026-10-25T00:00:01Z"
    });
    let mut archived_question = snapshot("20", "1");
    archived_question["session"]["archiveState"] = json!("archived");
    archived_question["elicitations"] = json!([question]);
    let question_event = json!({
        "sessionId": "20", "seq": "1", "kind": "elicitation", "payload": question
    });
    store
        .save_catalog(
            &machine.id,
            "2",
            json!({"machineId":"1","workspaces":[],"sessions":[],"sessionIds":["1","2","10","20"]}),
            json!({"providers":[]}),
        )
        .await
        .unwrap();
    store
        .sync_history(
            &machine.id,
            "20",
            archived_question.clone(),
            vec![question_event.clone()],
            vec![],
        )
        .await
        .unwrap();
    assert_eq!(
        store.session_snapshot(&machine.id, "20").await.unwrap()["snapshot"],
        archived_question
    );
    assert_eq!(
        store.events(&machine.id, "20", 0, 200).await.unwrap()["events"],
        json!([question_event])
    );
    store
        .set_machine_capabilities(&machine.id, json!({"agent":true,"desktop":false}))
        .await
        .unwrap();
    assert_eq!(
        store.machine(&machine.id).await.unwrap().capabilities["desktop"],
        false
    );
    let peer = PeerAuthorization {
        peer_id: uuid::Uuid::new_v4().to_string(),
        server_id: "https://control.test".into(),
        team_id: team.id.clone(),
        actor: PeerActor {
            kind: "user".into(),
            user_id: member.id.clone(),
            device_id: auth.device_id.clone(),
            source_machine: None,
        },
        target_machine: PeerTarget {
            id: machine.machine_id.clone(),
            origin_id: machine.origin_id.clone(),
            local_machine_id: "1".into(),
        },
        purpose: "agent".into(),
        transport: deskfleet_protocol::control::PeerTransport::Webrtc,
        actions: vec!["agent:read".into()],
        issued_at: timestamp(now_ms()),
        expires_at: timestamp(now_ms() + 86_400_000),
    };
    store
        .save_peer(&peer, &auth.id, now_ms() + 86_400_000)
        .await
        .unwrap();
    assert_eq!(
        store.valid_machine_peers(&machine.id).await.unwrap().len(),
        1
    );
    assert!(store.peer(&peer.peer_id, "another-login").await.is_err());
    store.logout(&auth.id).await.unwrap();
    assert!(store.authenticate(token).await.is_err());
    assert!(
        store
            .valid_machine_peers(&machine.id)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(store.revoke_login_peers(&auth.id).await.unwrap().len(), 1);
    store.revoke_machine(&admin.id, &machine.id).await.unwrap();
    assert!(store.authenticate_machine(&machine_token).await.is_err());
    let code = store
        .new_login_code(
            &member.id,
            &deskfleet_control_store::secret_hash("verifier"),
        )
        .await
        .unwrap();
    assert!(store.exchange_login_code(&code, "wrong").await.is_err());
    assert!(store.exchange_login_code(&code, "verifier").await.is_ok());
    assert!(store.exchange_login_code(&code, "verifier").await.is_err());
    store.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn postgres_team_usage_counts_current_members_and_retained_sessions() {
    let url = std::env::var("TEST_DATABASE_URL").expect("set TEST_DATABASE_URL to PostgreSQL");
    let store = ControlStore::connect(&url).await.unwrap();
    let issuer = format!("https://usage-fixture/{}", uuid::Uuid::new_v4());
    let admin = store
        .verified_user(
            &format!("admin-{}@fixture.test", issuer.rsplit('/').next().unwrap()),
            "Admin",
        )
        .await
        .unwrap();
    let member = store
        .verified_user("member@test.example", "Member")
        .await
        .unwrap();
    let team = store.create_team(&admin.id, "Usage team").await.unwrap();
    let other = store.create_team(&admin.id, "Other team").await.unwrap();
    assert_eq!(
        usage_counts(store.team_usage(&admin.id, &team.id).await.unwrap()),
        json!({"relayedBytes":"0", "activeSessionCount":0, "memberCount":1})
    );
    let invite = store
        .invite(&admin.id, &team.id, "member@test.example", "member")
        .await
        .unwrap();
    assert_eq!(
        store.team_usage(&admin.id, &team.id).await.unwrap()["memberCount"],
        1
    );
    store
        .accept_invite(&member.id, invite["token"].as_str().unwrap())
        .await
        .unwrap();
    assert_eq!(
        store.team_usage(&member.id, &team.id).await.unwrap()["memberCount"],
        2
    );

    let mut machines = Vec::new();
    for (name, team_id) in [
        ("first", &team.id),
        ("second", &team.id),
        ("other", &other.id),
    ] {
        let (machine, _) = store
            .enroll(
                &admin.id,
                team_id,
                name,
                &uuid::Uuid::new_v4().to_string(),
                "1",
                json!({}),
                &deskfleet_control_store::secret(),
            )
            .await
            .unwrap();
        // These machines have never connected or reported presence.
        assert!(!machine.online);
        assert!(machine.last_seen_at.is_none());
        machines.push(machine);
    }
    let mut generations = std::collections::HashMap::new();
    for (machine, session_id, archive_state) in [
        (&machines[0], "1", "active"),
        (&machines[0], "2", "archived"),
        (&machines[0], "3", "archiving"),
        (&machines[1], "1", "active"),
        (&machines[2], "1", "active"),
    ] {
        if archive_state != "archived" {
            let generation = uuid::Uuid::new_v4().to_string();
            store
                .reserve_session(&machine.id, &generation, "create", None)
                .await
                .unwrap();
            store
                .confirm_session_admission(&machine.id, &generation, &generation, session_id)
                .await
                .unwrap();
            generations.insert((machine.id.clone(), session_id.to_owned()), generation);
        }
        let mut state = snapshot(session_id, "0");
        state["session"]["archiveState"] = json!(archive_state);
        store
            .sync_history(&machine.id, session_id, state, vec![], vec![])
            .await
            .unwrap();
    }
    assert_eq!(
        usage_counts(store.team_usage(&member.id, &team.id).await.unwrap()),
        json!({"relayedBytes":"0", "activeSessionCount":3, "memberCount":2})
    );
    assert_eq!(
        usage_counts(store.team_usage(&admin.id, &other.id).await.unwrap()),
        json!({"relayedBytes":"0", "activeSessionCount":1, "memberCount":1})
    );
    // Archive, reject an older active snapshot, then restore the same Session.
    for (seq, archive_state, expected) in
        [("1", "archived", 2), ("0", "active", 2), ("2", "active", 3)]
    {
        if seq == "2" {
            let restored = uuid::Uuid::new_v4().to_string();
            store
                .reserve_session(&machines[0].id, &restored, "restore", Some("1"))
                .await
                .unwrap();
            store
                .confirm_session_admission(&machines[0].id, &restored, &restored, "1")
                .await
                .unwrap();
            generations.insert((machines[0].id.clone(), "1".into()), restored);
        }
        let mut state = snapshot("1", seq);
        state["session"]["archiveState"] = json!(archive_state);
        if let Some(generation) = generations.get(&(machines[0].id.clone(), "1".into())) {
            state["session"]["admissionGeneration"] = json!(generation);
        }
        store
            .sync_history(&machines[0].id, "1", state, vec![], vec![])
            .await
            .unwrap();
        if archive_state == "archived" {
            store
                .release_session_admission(
                    &machines[0].id,
                    "1",
                    &generations[&(machines[0].id.clone(), "1".into())],
                )
                .await
                .unwrap();
        }
        assert_eq!(
            store.team_usage(&admin.id, &team.id).await.unwrap()["activeSessionCount"],
            expected
        );
    }
    store
        .revoke_machine(&admin.id, &machines[1].id)
        .await
        .unwrap();
    assert_eq!(
        store.team_usage(&admin.id, &team.id).await.unwrap()["activeSessionCount"],
        2
    );
    store
        .change_member(&admin.id, &team.id, &member.id, None)
        .await
        .unwrap();
    assert_eq!(
        usage_counts(store.team_usage(&admin.id, &team.id).await.unwrap()),
        json!({"relayedBytes":"0", "activeSessionCount":2, "memberCount":1})
    );
    assert!(matches!(
        store.team_usage(&member.id, &team.id).await,
        Err(Error::Forbidden)
    ));
    assert_eq!(
        store.team_usage(&admin.id, &other.id).await.unwrap()["activeSessionCount"],
        1
    );
    store.close().await.unwrap();
}

async fn isolated_migration_schema() -> (sea_orm::DatabaseConnection, String) {
    use sea_orm::{ConnectOptions, ConnectionTrait, Database};
    let url = std::env::var("TEST_DATABASE_URL").expect("set TEST_DATABASE_URL to PostgreSQL");
    let mut options = ConnectOptions::new(url);
    options.max_connections(1).min_connections(1);
    let db = Database::connect(options).await.unwrap();
    let schema = format!("migration_test_{}", uuid::Uuid::new_v4().simple());
    db.execute_unprepared(&format!("CREATE SCHEMA {schema}"))
        .await
        .unwrap();
    db.execute_unprepared(&format!("SET search_path TO {schema}"))
        .await
        .unwrap();
    (db, schema)
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn postgres_migration_upgrades_both_version_37_layouts() {
    use deskfleet_control_store::schema::{applied_versions, migrate};
    use sea_orm::{ConnectionTrait, DbBackend, Statement};

    let (db, schema) = isolated_migration_schema().await;
    migrate(&db).await.unwrap();
    // Reconstruct main at v37, including an administrator's CAPTCHA setting.
    db.execute_unprepared(include_str!("../src/cloud_credit_rates_down.sql"))
        .await
        .unwrap();
    db.execute_unprepared(include_str!("../src/plan_limits_down.sql"))
        .await
        .unwrap();
    db.execute_unprepared(
        "DROP TABLE cp_cloud_token_usage, cp_cloud_agent_requests, cp_cloud_sessions;
         DELETE FROM cp_migrations WHERE version BETWEEN 38 AND 43 OR version = 45;
         UPDATE cp_site_settings SET captcha_enabled = true WHERE singleton",
    )
    .await
    .unwrap();
    migrate(&db).await.unwrap();
    let settings = db
        .query_one_raw(Statement::from_string(
            DbBackend::Postgres,
            "SELECT captcha_enabled FROM cp_site_settings WHERE singleton",
        ))
        .await
        .unwrap()
        .unwrap();
    assert!(settings.try_get::<bool>("", "captcha_enabled").unwrap());

    // The preview used v37 for the ledger and had v38–41 but no CAPTCHA column.
    db.execute_unprepared(include_str!("../src/cloud_credit_rates_down.sql"))
        .await
        .unwrap();
    db.execute_unprepared(
        "ALTER TABLE cp_site_settings DROP COLUMN captcha_enabled;
         DELETE FROM cp_migrations WHERE version IN (42,43);
         UPDATE cp_plan_limits SET super_agent_tokens = 175 WHERE plan = 'go';
         WITH team AS (INSERT INTO cp_teams(name) VALUES ('Existing team') RETURNING id)
         INSERT INTO cp_cloud_sessions(session_id, team_id, title)
             SELECT 'existing-session', id, 'Existing conversation' FROM team;
         INSERT INTO cp_cloud_token_usage(team_id, session_id, line, event_index,
                                          occurred_at, input_tokens, output_tokens)
             SELECT team_id, session_id, 2, 1, 1000, 7, 3 FROM cp_cloud_sessions",
    )
    .await
    .unwrap();
    migrate(&db).await.unwrap();
    let row = db
        .query_one_raw(Statement::from_string(
            DbBackend::Postgres,
            "SELECT captcha_enabled, super_agent_tokens, title, input_tokens, output_tokens, charged_credits::text
             FROM cp_cloud_token_usage JOIN cp_cloud_sessions USING (team_id, session_id)
             CROSS JOIN cp_plan_limits CROSS JOIN cp_site_settings
             WHERE session_id = 'existing-session' AND line = 2 AND event_index = 1
               AND plan = 'go' AND singleton",
        ))
        .await
        .unwrap()
        .unwrap();
    assert!(!row.try_get::<bool>("", "captcha_enabled").unwrap());
    assert_eq!(row.try_get::<i64>("", "super_agent_tokens").unwrap(), 175);
    assert_eq!(
        row.try_get::<String>("", "title").unwrap(),
        "Existing conversation"
    );
    assert_eq!(row.try_get::<i64>("", "input_tokens").unwrap(), 7);
    assert_eq!(row.try_get::<i64>("", "output_tokens").unwrap(), 3);
    let versions = applied_versions(&db).await.unwrap().unwrap();
    assert_eq!(row.try_get::<String>("", "charged_credits").unwrap(), "10");
    assert!((37..=43).all(|version| versions.contains(&version)));

    db.execute_unprepared(&format!("DROP SCHEMA {schema} CASCADE"))
        .await
        .unwrap();
    db.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn postgres_migration_can_revert_and_reapply_in_isolated_schema() {
    use sea_orm::{ConnectionTrait, DbBackend, Statement};
    let (db, schema) = isolated_migration_schema().await;
    db.execute_unprepared("CREATE TABLE cp_migrations (version INTEGER PRIMARY KEY)")
        .await
        .unwrap();
    db.execute_unprepared(include_str!("../src/schema.sql"))
        .await
        .unwrap();
    db.execute_unprepared(
        "INSERT INTO cp_migrations VALUES (1); INSERT INTO cp_teams(name) VALUES ('existing team')",
    )
    .await
    .unwrap();
    deskfleet_control_store::schema::migrate(&db).await.unwrap();
    let row = db
        .query_one_raw(Statement::from_string(
            DbBackend::Postgres,
            "SELECT EXISTS(SELECT 1 FROM cp_teams WHERE name='existing team') AND to_regclass('cp_google_identities') IS NOT NULL AND to_regclass('cp_turn_usage') IS NOT NULL AND to_regclass('cp_site_admins') IS NOT NULL AND to_regclass('cp_site_audit') IS NOT NULL AND EXISTS(SELECT 1 FROM cp_site_settings WHERE singleton AND site_name='DeskFleet' AND announcement='' AND allow_team_creation AND terms_of_service_url='' AND privacy_terms_url='') AS upgraded",
        ))
        .await
        .unwrap()
        .unwrap();
    assert!(row.try_get::<bool>("", "upgraded").unwrap());
    // Upgrade the previous default once, while preserving operator-set names.
    for (name, expected, upgrade) in [
        ("deskfleet", "DeskFleet", true),
        ("Research fleet", "Research fleet", true),
        ("deskfleet", "deskfleet", false),
    ] {
        if upgrade {
            db.execute_unprepared("DELETE FROM cp_migrations WHERE version=8")
                .await
                .unwrap();
        }
        db.execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "UPDATE cp_site_settings SET site_name=$1 WHERE singleton",
            vec![name.into()],
        ))
        .await
        .unwrap();
        deskfleet_control_store::schema::migrate(&db).await.unwrap();
        let settings = db
            .query_one_raw(Statement::from_string(
                DbBackend::Postgres,
                "SELECT site_name FROM cp_site_settings WHERE singleton",
            ))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            settings.try_get::<String>("", "site_name").unwrap(),
            expected
        );
    }
    deskfleet_control_store::schema::migrate(&db).await.unwrap();
    // Seed Solo rows across all three plan-constrained tables to verify rollback rewrites them cleanly.
    db.execute_unprepared(
        "INSERT INTO cp_billing_profiles (team_id, plan, paid_through, period_anchor, grant_plan)
         SELECT id, 'solo', 9999999999999, 0, 'solo' FROM cp_teams WHERE name = 'existing team';
         INSERT INTO cp_checkout_attempts (request_id, team_id, plan, status, created_at)
         SELECT '00000000-0000-0000-0000-000000000001', id, 'solo', 'expired', 0
         FROM cp_teams WHERE name = 'existing team';",
    )
    .await
    .unwrap();
    deskfleet_control_store::schema::down(&db).await.unwrap();
    let row = db
        .query_one_raw(Statement::from_string(
            DbBackend::Postgres,
            "SELECT to_regclass('cp_users') IS NULL AND to_regclass('cp_google_identities') IS NULL AND to_regclass('cp_turn_usage') IS NULL AND to_regclass('cp_site_admins') IS NULL AND to_regclass('cp_site_settings') IS NULL AND to_regclass('cp_site_audit') IS NULL AS removed",
        ))
        .await
        .unwrap()
        .unwrap();
    assert!(row.try_get::<bool>("", "removed").unwrap());
    assert_eq!(
        deskfleet_control_store::schema::applied_versions(&db)
            .await
            .unwrap(),
        Some(Vec::new())
    );
    deskfleet_control_store::schema::migrate(&db).await.unwrap();
    db.execute_unprepared(&format!("DROP SCHEMA {schema} CASCADE"))
        .await
        .unwrap();
    db.close().await.unwrap();
}
