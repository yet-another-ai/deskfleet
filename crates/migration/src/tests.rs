use super::*;
use sea_orm_migration::sea_orm::Database;

mod transactions;

struct ElicitationBaseline;

#[async_trait::async_trait]
impl MigratorTrait for ElicitationBaseline {
    fn migrations() -> Vec<Box<dyn MigrationTrait>> {
        vec![
            Box::new(m20261023_000001_create_catalog::Migration),
            Box::new(m20261023_000002_agent_sessions::Migration),
            Box::new(m20261025_000003_agent_elicitations::Migration),
        ]
    }
}

struct ArchiveBaseline;

#[async_trait::async_trait]
impl MigratorTrait for ArchiveBaseline {
    fn migrations() -> Vec<Box<dyn MigrationTrait>> {
        vec![
            Box::new(m20261023_000001_create_catalog::Migration),
            Box::new(m20261023_000002_agent_sessions::Migration),
            Box::new(m20261025_000003_session_archive::Migration),
        ]
    }
}

async fn upgrade_baseline<M: MigratorTrait>() {
    let db = Database::connect("sqlite::memory:").await.unwrap();
    M::up(&db, None).await.unwrap();
    assert_eq!(
        Migrator::get_pending_migrations(&db).await.unwrap().len(),
        Migrator::migrations().len() - M::migrations().len()
    );

    Migrator::up(&db, None).await.unwrap();
    let schema = SchemaManager::new(&db);
    assert!(schema.has_table("agent_elicitations").await.unwrap());
    assert!(
        schema
            .has_column("agent_sessions", "archive_state")
            .await
            .unwrap()
    );
    assert!(
        schema
            .has_column("workspace_sessions", "machine_id")
            .await
            .unwrap()
    );
    assert!(
        Migrator::get_pending_migrations(&db)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(schema.has_column("workspaces", "trusted").await.unwrap());
    assert_eq!(
        Migrator::get_applied_migrations(&db).await.unwrap().len(),
        Migrator::migrations().len()
    );

    assert!(schema.has_table("super_agent_state").await.unwrap());
    assert!(schema.has_table("sync_outbox").await.unwrap());
    assert!(
        schema
            .has_table("super_agent_follow_up_auth")
            .await
            .unwrap()
    );
    assert!(
        schema
            .has_table("super_agent_follow_up_source")
            .await
            .unwrap()
    );
    assert!(schema.has_table("super_agent_follow_up_run").await.unwrap());
    assert!(
        schema
            .has_table("super_agent_follow_up_action")
            .await
            .unwrap()
    );
    Migrator::down(&db, None).await.unwrap();
    assert!(!schema.has_table("super_agent_state").await.unwrap());
    assert!(
        !schema
            .has_table("super_agent_follow_up_auth")
            .await
            .unwrap()
    );
    assert!(!schema.has_table("agent_elicitations").await.unwrap());
    assert!(!schema.has_table("agent_sessions").await.unwrap());
    Migrator::up(&db, None).await.unwrap();
    assert!(schema.has_table("agent_elicitations").await.unwrap());
    assert!(
        schema
            .has_column("agent_sessions", "archive_state")
            .await
            .unwrap()
    );
    db.close().await.unwrap();
}

#[tokio::test]
async fn elicitation_catalog_upgrades_with_archive_state() {
    upgrade_baseline::<ElicitationBaseline>().await;
}

#[tokio::test]
async fn archive_catalog_upgrades_with_elicitations() {
    upgrade_baseline::<ArchiveBaseline>().await;
}

#[tokio::test]
async fn query_indexes_upgrade_existing_receipts_without_rewriting_audit_json() {
    use sea_orm_migration::sea_orm::{ConnectionTrait, DbBackend, Statement};

    let db = Database::connect("sqlite::memory:").await.unwrap();
    Migrator::up(&db, Some(5)).await.unwrap();
    db.execute_unprepared(
        "INSERT INTO agent_commands (id, state, record_json, operation_id, is_canonical) \
         VALUES (1, 'completed', '{\"sessionId\":\"10\"}', 'old-operation', TRUE)",
    )
    .await
    .unwrap();
    Migrator::up(&db, None).await.unwrap();
    let row = db
        .query_one_raw(Statement::from_string(
            DbBackend::Sqlite,
            "SELECT record_json, revision FROM agent_commands WHERE id = 1",
        ))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        row.try_get::<String>("", "record_json").unwrap(),
        "{\"sessionId\":\"10\"}"
    );
    assert_eq!(row.try_get::<i64>("", "revision").unwrap(), 0);
    Migrator::down(&db, Some(Migrator::migrations().len() as u32 - 5))
        .await
        .unwrap();
    assert!(
        !SchemaManager::new(&db)
            .has_column("agent_commands", "revision")
            .await
            .unwrap()
    );
    Migrator::up(&db, None).await.unwrap();
    db.close().await.unwrap();
}
