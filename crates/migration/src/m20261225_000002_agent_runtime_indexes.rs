use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    fn use_transaction(&self) -> Option<bool> {
        Some(true)
    }

    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // SQLite expression index columns are not supported by SeaQuery.
        // The turn index also covers ownership checks for non-MCP participants.
        let db = manager.get_connection();
        db.execute_unprepared(
            "CREATE INDEX idx_agent_inputs_turn ON agent_inputs
             (session_id, json_extract(record_json, '$.turnId'), json_extract(record_json, '$.actualDelivery'))
             WHERE json_extract(record_json, '$.turnId') IS NOT NULL",
        ).await?;
        db.execute_unprepared(
            "CREATE INDEX idx_agent_turns_consumed ON agent_turns (session_id)
             WHERE json_extract(record_json, '$.consumed') = 1",
        )
        .await?;
        db.execute_unprepared(
            r#"CREATE INDEX idx_agent_inputs_delegated ON agent_inputs
                (session_id, json_extract(record_json, '$.author.via'),
                 json_extract(record_json, '$.content[0]._meta."deskfleet/sessionExchange".continueInputId'),
                 json_extract(record_json, '$.turnId'), id)
                WHERE json_extract(record_json, '$.author.via') IS NOT NULL
                  AND (json_extract(record_json, '$.content[0]._meta."deskfleet/delegation".requestId') IS NOT NULL
                    OR json_extract(record_json, '$.content[0]._meta."deskfleet/sessionExchange".continueInputId') IS NOT NULL)"#,
        ).await?;
        db.execute_unprepared(
            "CREATE INDEX idx_agent_commands_result ON agent_commands
             (session_id, json_extract(record_json, '$.params.inputId'),
              json_extract(record_json, '$.params.turnId'), json_extract(record_json, '$.params.elicitationId'))
             WHERE is_canonical = TRUE AND state = 'completed'
               AND json_extract(record_json, '$.method') = '_deskfleet/mcp/result'",
        ).await?;
        manager
            .create_index(
                Index::create()
                    .name("idx_agent_inputs_dispatching")
                    .table("agent_inputs")
                    .col("session_id")
                    .and_where(Expr::col("state").eq("dispatching"))
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for name in [
            "idx_agent_inputs_dispatching",
            "idx_agent_commands_result",
            "idx_agent_inputs_delegated",
            "idx_agent_inputs_turn",
            "idx_agent_turns_consumed",
        ] {
            manager
                .drop_index(Index::drop().name(name).to_owned())
                .await?;
        }
        Ok(())
    }
}
