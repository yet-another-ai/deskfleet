//! Static PostgreSQL migrations run under a transaction-scoped advisory lock.
//! Each version owns both directions. The runner alone updates the ledger.
use crate::{
    Result,
    entities::{
        cp_cloud_sessions, cp_cloud_token_usage, cp_migrations as migrations,
        cp_push_subscriptions as push_subscriptions, cp_site_settings as site_settings,
    },
};
use Step::*;
use sea_orm::sea_query::{Alias, ColumnDef, Expr, ExprTrait, Func, Query, Table};
use sea_orm::{
    ConnectionTrait, DatabaseConnection, DatabaseTransaction, EntityName, EntityTrait, QueryOrder,
    QuerySelect, Schema, TransactionTrait,
};

enum Step {
    Sql(&'static str),
    BackfillSearch,
    CreatePushSubscriptions,
    DropPushSubscriptions,
    AddCaptchaSetting,
    DropCaptchaSetting,
    DropCloudSessions,
    DropCloudTokenUsage,
}

// include_str! requires a literal path. Resolve both files from one name at compile time.
macro_rules! sql_migration {
    ($version:literal, $name:literal) => {
        (
            $version,
            &[Sql(include_str!(concat!($name, ".sql")))],
            &[Sql(include_str!(concat!($name, "_down.sql")))],
        )
    };
}

// Ordered by permanent version number, with up and down steps in execution order.
// Data-only changes and replacements dropped by earlier versions need no down steps.
const MIGRATIONS: &[(i32, &[Step], &[Step])] = &[
    sql_migration!(1, "schema"),
    sql_migration!(2, "turn_usage"),
    sql_migration!(3, "site"),
    sql_migration!(4, "billing"),
    (
        5,
        &[
            Sql(include_str!("realtime.sql")),
            Sql(include_str!("peer_negotiations.sql")),
        ],
        &[
            Sql(include_str!("peer_negotiations_down.sql")),
            Sql(include_str!("realtime_down.sql")),
        ],
    ),
    (
        6,
        &[
            Sql(include_str!("identity_performance.sql")),
            Sql(include_str!("billing_performance.sql")),
            Sql(include_str!("history_performance.sql")),
        ],
        &[
            Sql(include_str!("history_performance_down.sql")),
            Sql(include_str!("billing_performance_down.sql")),
            Sql(include_str!("identity_performance_down.sql")),
        ],
    ),
    sql_migration!(7, "site_terms"),
    (
        8,
        &[Sql(
            "UPDATE cp_site_settings SET site_name='DeskFleet' WHERE singleton AND site_name='deskfleet'",
        )],
        &[],
    ),
    sql_migration!(9, "billing_annual"),
    sql_migration!(10, "billing_analytics"),
    (11, &[Sql(include_str!("peer_transport.sql"))], &[]),
    sql_migration!(12, "team_owner"),
    (
        13,
        &[Sql(
            "CREATE TABLE cp_github_identities (subject TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE REFERENCES cp_users(id))",
        )],
        &[Sql("DROP TABLE cp_github_identities")],
    ),
    (
        14,
        &[
            Sql("CREATE SEQUENCE cp_authentication_generation"),
            Sql(
                "ALTER TABLE cp_users ADD COLUMN authentication_generation BIGINT NOT NULL DEFAULT 0",
            ),
        ],
        &[
            Sql("ALTER TABLE cp_users DROP COLUMN authentication_generation"),
            Sql("DROP SEQUENCE cp_authentication_generation"),
        ],
    ),
    (
        15,
        &[Sql(include_str!("github_app.sql"))],
        &[Sql("DROP TABLE cp_github_app_authorizations")],
    ),
    (16, &[Sql(include_str!("session_activity.sql"))], &[]),
    (
        17,
        &[Sql(
            "CREATE TABLE cp_google_identities (subject TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE REFERENCES cp_users(id))",
        )],
        &[Sql("DROP TABLE cp_google_identities")],
    ),
    sql_migration!(18, "ai_usage/projection"),
    sql_migration!(19, "search/schema"),
    sql_migration!(20, "turn_settings"),
    sql_migration!(21, "team_turn"),
    (
        22,
        &[
            Sql(include_str!("machine_registrations.sql")),
            BackfillSearch,
        ],
        &[Sql(include_str!("machine_registrations_down.sql"))],
    ),
    sql_migration!(23, "cloudflare_turn"),
    sql_migration!(24, "signaling_budgets"),
    sql_migration!(25, "peer_budgets"),
    sql_migration!(26, "history_event_original"),
    sql_migration!(27, "turn_usage_peer_retention"),
    sql_migration!(28, "history_retention"),
    sql_migration!(29, "turn_usage_compaction"),
    sql_migration!(30, "billing_grants"),
    sql_migration!(31, "history_purge"),
    sql_migration!(32, "account_deletion"),
    sql_migration!(33, "account_create"),
    (
        34,
        &[
            Sql(include_str!("creation_timestamps.sql")),
            Sql(include_str!("cloudflare_turn_daily.sql")),
        ],
        &[
            Sql(include_str!("cloudflare_turn_daily_down.sql")),
            Sql(include_str!("creation_timestamps_down.sql")),
        ],
    ),
    sql_migration!(35, "site_telemetry"),
    (36, &[CreatePushSubscriptions], &[DropPushSubscriptions]),
    (37, &[AddCaptchaSetting], &[DropCaptchaSetting]),
    (
        38,
        &[Sql(include_str!("cloud_sessions.sql"))],
        &[DropCloudSessions],
    ),
    sql_migration!(39, "cloud_agent_requests"),
    sql_migration!(40, "plan_limits"),
    sql_migration!(41, "cloud_session_inbox"),
    (
        42,
        &[Sql(include_str!("cloud_token_usage.sql"))],
        &[DropCloudTokenUsage],
    ),
    sql_migration!(43, "cloud_credit_rates"),
    sql_migration!(44, "super_agent_config"),
    (
        45,
        &[Sql(
            "ALTER TABLE cp_cloud_sessions ADD COLUMN archived boolean NOT NULL DEFAULT false, ADD COLUMN deleted_at bigint",
        )],
        &[Sql(
            "ALTER TABLE cp_cloud_sessions DROP COLUMN archived, DROP COLUMN deleted_at",
        )],
    ),
    sql_migration!(46, "billing_trials"),
    (
        47,
        &[Sql(include_str!("session_exchanges.sql"))],
        &[Sql("DROP TABLE cp_session_exchanges")],
    ),
    sql_migration!(48, "cloud_sync"),
    sql_migration!(49, "billing_solo"),
    sql_migration!(50, "session_heads"),
    sql_migration!(51, "sidebar_summary"),
    sql_migration!(52, "catalog_members"),
    sql_migration!(53, "cloud_agent_memory"),
    sql_migration!(54, "sync_changes"),
    sql_migration!(55, "sync_history_projection"),
];

async fn run_steps(tx: &DatabaseTransaction, steps: &[Step]) -> Result<()> {
    for step in steps {
        match step {
            Sql(sql) => {
                tx.execute_unprepared(sql).await?;
            }
            BackfillSearch => crate::search::backfill(tx).await?,
            CreatePushSubscriptions => {
                let schema = Schema::new(tx.get_database_backend());
                tx.execute(&schema.create_table_from_entity(push_subscriptions::Entity))
                    .await?;
                for index in schema.create_index_from_entity(push_subscriptions::Entity) {
                    tx.execute(&index).await?;
                }
            }
            DropPushSubscriptions => {
                tx.execute(Table::drop().table(push_subscriptions::Entity))
                    .await?;
            }
            AddCaptchaSetting => {
                tx.execute(
                    Table::alter().table(site_settings::Entity).add_column(
                        ColumnDef::new(site_settings::Column::CaptchaEnabled)
                            .boolean()
                            .not_null()
                            .default(false),
                    ),
                )
                .await?;
            }
            DropCaptchaSetting => {
                tx.execute(
                    Table::alter()
                        .table(site_settings::Entity)
                        .drop_column(site_settings::Column::CaptchaEnabled),
                )
                .await?;
            }
            DropCloudSessions => {
                tx.execute(Table::drop().table(cp_cloud_sessions::Entity))
                    .await?;
            }
            DropCloudTokenUsage => {
                tx.execute(Table::drop().table(cp_cloud_token_usage::Entity))
                    .await?;
            }
        }
    }
    Ok(())
}

async fn locked_transaction(db: &DatabaseConnection) -> Result<DatabaseTransaction> {
    let tx = db.begin().await?;
    tx.execute(
        Query::select()
            .expr(Func::cust(Alias::new("pg_advisory_xact_lock")).arg(Expr::val(761946021_i64))),
    )
    .await?;
    Ok(tx)
}

async fn versions(db: &impl ConnectionTrait) -> Result<Vec<i32>> {
    Ok(migrations::Entity::find()
        .select_only()
        .column(migrations::Column::Version)
        .order_by_asc(migrations::Column::Version)
        .into_tuple::<i32>()
        .all(db)
        .await?)
}

/// Apply missing central migrations, including gaps in an existing ledger.
pub async fn migrate(db: &DatabaseConnection) -> Result<()> {
    let tx = locked_transaction(db).await?;
    tx.execute(
        Table::create()
            .table(migrations::Entity)
            .if_not_exists()
            .col(
                ColumnDef::new(migrations::Column::Version)
                    .integer()
                    .primary_key(),
            ),
    )
    .await?;
    let applied = versions(&tx).await?;
    for &(version, up, _) in MIGRATIONS {
        if applied.binary_search(&version).is_ok() {
            continue;
        }
        run_steps(&tx, up).await?;
        tx.execute(
            Query::insert()
                .into_table(migrations::Entity)
                .columns([migrations::Column::Version])
                .values_panic([version.into()]),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// Revert the central schema. This permanently drops all central records.
pub async fn down(db: &DatabaseConnection) -> Result<()> {
    let tx = locked_transaction(db).await?;
    let applied = versions(&tx).await?;
    for &(version, _, down) in MIGRATIONS.iter().rev() {
        if applied.binary_search(&version).is_err() {
            continue;
        }
        run_steps(&tx, down).await?;
        migrations::Entity::delete_by_id(version).exec(&tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

/// List applied migrations, or return `None` before the migration ledger exists.
///
/// # Errors
/// Returns database errors when the ledger cannot be inspected.
pub async fn applied_versions(db: &DatabaseConnection) -> Result<Option<Vec<i32>>> {
    let exists: bool = crate::one_query(
        db,
        Query::select().expr_as(
            Expr::expr(
                Func::cust(Alias::new("to_regclass"))
                    .arg(Expr::val(migrations::Entity.table_name())),
            )
            .is_not_null(),
            Alias::new("present"),
        ),
    )
    .await?
    .try_get("", "present")?;
    if !exists {
        return Ok(None);
    }
    Ok(Some(versions(db).await?))
}

#[cfg(test)]
mod tests {
    #[test]
    fn migration_versions_are_strictly_increasing() {
        assert!(super::MIGRATIONS.is_sorted_by(|a, b| a.0 < b.0));
    }
}
