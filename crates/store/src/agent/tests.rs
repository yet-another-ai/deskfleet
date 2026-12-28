use super::queries;
use crate::LocalCatalog;
use sea_orm::{ConnectionTrait, sea_query::SelectStatement};

#[tokio::test]
async fn runtime_queries_seek_pending_rows_and_indexed_counts() {
    use super::runtime::{AgentRuntimeQuery, counts, selected_inputs, selected_turns};
    let local = LocalCatalog::open_in_memory("runtime plan").await.unwrap();
    let options = AgentRuntimeQuery {
        input_id: Some(5.into()),
        turn_id: Some(6.into()),
        include_counts: true,
        include_latest_turn: true,
        ..Default::default()
    };
    let inputs = plan(&local, selected_inputs(1, &options, &[])).await;
    let active = plan(&local, selected_turns(1, &options)).await;
    let counts = plan(&local, counts(1)).await;
    assert!(
        inputs.contains("idx_agent_inputs_pending")
            && inputs.contains("idx_agent_inputs_dispatching"),
        "{inputs}\n{active}\n{counts}"
    );
    assert!(active.contains("idx_agent_turns_active"), "{active}");
    assert!(counts.contains("idx_agent_turns_consumed"), "{counts}");
    let style = plan(&local, super::prompt::reply_style(1, 1.into())).await;
    assert!(
        style.contains("idx_input_style") && style.contains("idx_turn_by_input"),
        "{style}"
    );
    local.close().await.unwrap();
}

#[tokio::test]
async fn recovery_and_telemetry_use_work_indexes() {
    let local = LocalCatalog::open_in_memory("plans").await.unwrap();
    let backlog = plan(&local, super::recovery::system_backlogs(1)).await;
    assert!(backlog.contains("idx_agent_inputs_pending"), "{backlog}");
    for id in [None, Some(1.into())] {
        let outbox = plan(&local, super::recovery::result_candidates(1, id)).await;
        assert!(outbox.contains("idx_agent_inputs_delegated"), "{outbox}");
        assert!(outbox.contains("idx_agent_commands_result"), "{outbox}");
        assert!(
            outbox.contains("idx_agent_commands_result (session_id=? AND <expr>=?"),
            "{outbox}"
        );
    }
    let evidence = plan(
        &local,
        super::recovery::evidence_inputs(1, &[2].into(), &[3].into()),
    )
    .await;
    for index in [
        "idx_agent_inputs_turn",
        "idx_agent_inputs_dispatching",
        "idx_agent_inputs_delegated",
    ] {
        assert!(evidence.contains(index), "{index}: {evidence}");
    }
    let telemetry = plan(&local, super::telemetry::telemetry(1, &[1.into()])).await;
    for name in [
        "idx_agent_inputs_pending",
        "idx_agent_inputs_dispatching",
        "idx_agent_turns_active",
        "idx_agent_permissions_pending",
        "idx_agent_elicitations_pending",
    ] {
        assert!(telemetry.contains(name), "{name}: {telemetry}");
    }
    let cleanup = plan(
        &local,
        super::snapshots::cleanup_states_query(1, &[1.into()]),
    )
    .await;
    for name in [
        "idx_agent_turns_active",
        "idx_agent_runs_active",
        "idx_agent_inputs_pending",
        "idx_agent_inputs_dispatching",
        "idx_agent_permissions_pending",
        "idx_agent_elicitations_pending",
        "idx_agent_inputs_session",
        "idx_agent_turns_session",
    ] {
        assert!(cleanup.contains(name), "{name}: {cleanup}");
    }
    assert!(!cleanup.contains("TEMP B-TREE"), "{cleanup}");
    local.close().await.unwrap();
}

#[tokio::test]
async fn session_queries_seek_full_indexes_without_sorting() {
    let local = LocalCatalog::open_in_memory("plans").await.unwrap();
    for (query, table) in [
        (queries::inputs(&[1, 2]), "agent_inputs"),
        (queries::turns(&[1, 2]), "agent_turns"),
        (queries::permissions(&[1, 2]), "agent_permissions"),
        (queries::elicitations(&[1, 2]), "agent_elicitations"),
        (queries::commands(1), "agent_commands"),
    ] {
        let plan = plan(&local, query).await;
        assert!(
            plan.contains(&format!("SEARCH {table} USING INDEX idx_{table}_session")),
            "{table}: {plan}"
        );
        assert!(!plan.contains("TEMP B-TREE"), "{table}: {plan}");
    }
    local.close().await.unwrap();
}

#[tokio::test]
async fn canonical_and_deleted_receipt_queries_seek_their_partial_indexes() {
    let local = LocalCatalog::open_in_memory("plans").await.unwrap();
    let canonical = plan(&local, queries::command("operation")).await;
    assert!(
        canonical.contains("SEARCH agent_commands USING INDEX idx_agent_commands_operation"),
        "{canonical}"
    );
    let deleted = plan(&local, queries::deleted_admission(1)).await;
    assert!(
        deleted.contains("SEARCH agent_commands USING INDEX idx_agent_commands_deleted_session"),
        "{deleted}"
    );
    local.close().await.unwrap();
}

#[tokio::test]
async fn command_revision_query_seeks_the_session_and_revision_range() {
    let local = LocalCatalog::open_in_memory("plans").await.unwrap();
    let plan = plan(&local, queries::command_changes(1, 100)).await;
    assert!(
        plan.contains("SEARCH agent_commands USING INDEX idx_agent_commands_revision"),
        "{plan}"
    );
    assert!(plan.contains("revision>?"), "{plan}");
    assert!(!plan.contains("TEMP B-TREE"), "{plan}");
    local.close().await.unwrap();
}

async fn plan(local: &LocalCatalog, query: SelectStatement) -> String {
    let db = local.catalog.database();
    let mut statement = db.get_database_backend().build(&query);
    // EXPLAIN is a test diagnostic; the query and bindings are produced by SeaQuery.
    statement.sql = format!("EXPLAIN QUERY PLAN {}", statement.sql);
    db.query_all_raw(statement)
        .await
        .unwrap()
        .iter()
        .map(|row| row.try_get::<String>("", "detail").unwrap())
        .collect::<Vec<_>>()
        .join("\n")
}
