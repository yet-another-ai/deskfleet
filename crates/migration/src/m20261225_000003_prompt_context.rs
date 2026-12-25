use deskfleet_model::agent::prompt_flags;
use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    fn use_transaction(&self) -> Option<bool> {
        Some(true)
    }

    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let db = manager.get_connection();
        db.execute_unprepared(
            "ALTER TABLE agent_inputs ADD COLUMN reply_style BOOLEAN;
             ALTER TABLE agent_inputs ADD COLUMN ordinary_task BOOLEAN NOT NULL DEFAULT TRUE;",
        )
        .await?;
        // Only a command can change either default. Process candidates in
        // bounded pages and use the same classifier as new submissions.
        let mut after = 0i64;
        loop {
            let rows = db
                .query_all(
                    Query::select()
                        .columns(["id", "record_json"])
                        .from("agent_inputs")
                        .and_where(Expr::col("id").gt(after))
                        .cond_where(
                            Condition::any()
                                .add(Expr::col("record_json").like("%adhd%"))
                                .add(Expr::col("record_json").like("%normal mode%"))
                                .add(Expr::col("record_json").like("%deskfleet/composerProvider%")),
                        )
                        .order_by("id", Order::Asc)
                        .limit(16),
                )
                .await?;
            if rows.is_empty() {
                break;
            }
            for row in rows {
                after = row.try_get("", "id")?;
                let record: serde_json::Value =
                    serde_json::from_str(&row.try_get::<String>("", "record_json")?)
                        .map_err(|error| DbErr::Custom(error.to_string()))?;
                let Some(content) = record["content"].as_array() else {
                    continue;
                };
                let (style, ordinary) = prompt_flags(content);
                if style.is_some() || !ordinary {
                    db.execute(
                        Query::update()
                            .table("agent_inputs")
                            .value("reply_style", style)
                            .value("ordinary_task", ordinary)
                            .and_where(Expr::col("id").eq(after)),
                    )
                    .await?;
                }
            }
        }
        db.execute_unprepared(
            "CREATE INDEX idx_input_style ON agent_inputs(session_id, id, state, reply_style)
                WHERE reply_style IS NOT NULL;
             CREATE INDEX idx_turn_by_input ON agent_turns(initial_input_id, session_id);
             CREATE INDEX idx_agent_configuration ON agent_events(session_id, seq)
                WHERE json_extract(record_json, '$.payload.update.sessionUpdate') IN ('available_commands_update', 'config_option_update')
                   OR json_extract(record_json, '$.payload.method') = '_deskfleet/session/create'
                   OR json_extract(record_json, '$.payload.state') = 'starting'",
        ).await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .get_connection()
            .execute_unprepared(
                "DROP INDEX idx_agent_configuration;
             DROP INDEX idx_turn_by_input;
             DROP INDEX idx_input_style;
             ALTER TABLE agent_inputs DROP COLUMN ordinary_task;
             ALTER TABLE agent_inputs DROP COLUMN reply_style;",
            )
            .await?;
        Ok(())
    }
}
