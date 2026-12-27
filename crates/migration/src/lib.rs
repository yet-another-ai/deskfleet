//! Versioned database migrations for the DeskFleet resource catalog.

pub use sea_orm_migration::prelude::*;

mod m20261023_000001_create_catalog;
mod m20261023_000002_agent_sessions;
mod m20261025_000003_agent_elicitations;
mod m20261025_000003_session_archive;
mod m20261027_000004_optional_session_workspace;
mod m20261028_000005_agent_query_indexes;

/// Applies the catalog migrations in their declared order.
///
/// Ordinary migrations opt into one transaction for their schema changes and
/// history record. SQLite otherwise commits every statement separately, making
/// first-run file catalogs perform many durable disk flushes. The table-rebuild
/// migration remains outside a transaction so its foreign-key PRAGMAs work.
pub struct Migrator;

mod m20261119_000001_super_agent;
mod m20261123_000001_super_agent_follow_up;
mod m20261224_000001_workspace_trust;
mod m20261225_000001_session_detail_seq;
mod m20261225_000002_agent_runtime_indexes;
mod m20261225_000003_prompt_context;
mod m20261227_000001_sync_outbox;

#[async_trait::async_trait]
impl MigratorTrait for Migrator {
    fn migrations() -> Vec<Box<dyn MigrationTrait>> {
        vec![
            Box::new(m20261023_000001_create_catalog::Migration),
            Box::new(m20261023_000002_agent_sessions::Migration),
            Box::new(m20261025_000003_agent_elicitations::Migration),
            Box::new(m20261025_000003_session_archive::Migration),
            Box::new(m20261027_000004_optional_session_workspace::Migration),
            Box::new(m20261028_000005_agent_query_indexes::Migration),
            Box::new(m20261119_000001_super_agent::Migration),
            Box::new(m20261123_000001_super_agent_follow_up::Migration),
            Box::new(m20261224_000001_workspace_trust::Migration),
            Box::new(m20261225_000001_session_detail_seq::Migration),
            Box::new(m20261225_000002_agent_runtime_indexes::Migration),
            Box::new(m20261225_000003_prompt_context::Migration),
            Box::new(m20261227_000001_sync_outbox::Migration),
        ]
    }
}

#[cfg(test)]
mod tests;
