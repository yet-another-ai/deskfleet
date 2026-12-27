use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    fn use_transaction(&self) -> Option<bool> {
        Some(true)
    }

    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // The version must not be reused after draining the last row. Session
        // zero denotes the catalog, including removals. Existing databases
        // are reconciled by the authenticated progress handshake as before.
        manager
            .get_connection()
            .execute_unprepared(
                "CREATE TABLE sync_outbox (
                version INTEGER PRIMARY KEY AUTOINCREMENT,
                machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
                session_id INTEGER NOT NULL,
                event_seq INTEGER,
                head_seq INTEGER,
                receipt_revision INTEGER,
                UNIQUE (machine_id, session_id)
            )",
            )
            .await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(Table::drop().table("sync_outbox").to_owned())
            .await
    }
}
