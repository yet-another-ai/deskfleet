use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    fn use_transaction(&self) -> Option<bool> {
        Some(true)
    }

    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .alter_table(
                Table::alter()
                    .table("agent_sessions")
                    .add_column(
                        ColumnDef::new("detail_seq")
                            .big_integer()
                            .not_null()
                            .default(0),
                    )
                    .to_owned(),
            )
            .await?;
        // Require a complete snapshot until the receiver has acknowledged
        // all records that predate the new watermark.
        manager
            .get_connection()
            .execute_unprepared("UPDATE agent_sessions SET detail_seq = last_event_seq")
            .await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .alter_table(
                Table::alter()
                    .table("agent_sessions")
                    .drop_column("detail_seq")
                    .to_owned(),
            )
            .await
    }
}
