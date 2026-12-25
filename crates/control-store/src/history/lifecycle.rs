use crate::entities::cp_session_heads as heads;
use crate::entities::{
    cp_catalog_members as members, cp_catalogs as catalogs,
    cp_machine_registrations as registrations, cp_sessions as sessions,
};
use crate::{Error, Result, now_ms};
use sea_orm::{
    ConnectionTrait,
    sea_query::{Expr, ExprTrait, LockType, Query, SelectStatement},
};

/// Keep the parent identity stable for foreign keys without excluding other
/// uploads, catalog changes, heartbeats or revocation.
pub(super) async fn lock_registration(
    db: &impl ConnectionTrait,
    registration: i64,
    token_hash: Option<&str>,
) -> Result<()> {
    guard_registration(db, registration, token_hash, LockType::KeyShare).await
}

/// Revocation is a non-key UPDATE. Recheck the credential and fence that
/// update only at commit, after all expensive projection work has finished.
pub(super) async fn confirm_registration(
    db: &impl ConnectionTrait,
    registration: i64,
    token_hash: Option<&str>,
) -> Result<()> {
    if token_hash.is_some() {
        guard_registration(db, registration, token_hash, LockType::Share).await?;
    }
    Ok(())
}

async fn guard_registration(
    db: &impl ConnectionTrait,
    registration: i64,
    token_hash: Option<&str>,
    mode: LockType,
) -> Result<()> {
    let mut lock = Query::select();
    lock.column(registrations::Column::Id)
        .from(registrations::Entity)
        .and_where(Expr::col(registrations::Column::Id).eq(registration))
        .lock(mode);
    // Each machine upload commits independently; a concurrent re-enrollment
    // can rotate the token while retaining both public and registration IDs.
    if let Some(hash) = token_hash {
        lock.and_where(Expr::col(registrations::Column::Revoked).not())
            .and_where(Expr::col(registrations::Column::TokenHash).eq(hash));
    }
    if db.query_one(&lock).await?.is_none() {
        return Err(if token_hash.is_some() {
            Error::Unauthorized
        } else {
            Error::NotFound
        });
    }
    Ok(())
}

pub(super) async fn mark_removed(db: &impl ConnectionTrait, registration: i64) -> Result<()> {
    // Live metadata is disposable. Never let removed bodies survive an inventory refresh.
    db.execute(
        Query::delete()
            .from_table(heads::Entity)
            .and_where(Expr::col(heads::Column::RegistrationId).eq(registration))
            .and_where(
                Expr::exists(member(
                    registration,
                    Expr::col((heads::Entity, heads::Column::SessionId)),
                ))
                .not(),
            ),
    )
    .await?;
    db.execute(
        Query::update()
            .table(sessions::Entity)
            .value(sessions::Column::DeletedAt, now_ms())
            .and_where(Expr::col(sessions::Column::RegistrationId).eq(registration))
            .and_where(Expr::col(sessions::Column::DeletedAt).is_null())
            .and_where(
                Expr::exists(member(
                    registration,
                    Expr::col((sessions::Entity, sessions::Column::SessionId)),
                ))
                .not(),
            ),
    )
    .await?;
    Ok(())
}

pub(super) fn member(registration: i64, session: Expr) -> SelectStatement {
    Query::select()
        .expr(Expr::val(1))
        .from(members::Entity)
        .and_where(Expr::col(members::Column::RegistrationId).eq(registration))
        .and_where(Expr::col(members::Column::SessionId).eq(session))
        .to_owned()
}

/// A Session upload pins only its own membership. A catalog that drops the
/// Session deletes this key before applying the tombstone in a new statement
/// snapshot. The next upload either sees the surviving key or fails.
pub(super) async fn require_inventory(
    db: &impl ConnectionTrait,
    registration: i64,
    session: &str,
    token_hash: Option<&str>,
) -> Result<()> {
    let inventory = Query::select()
        .expr(Expr::val(1))
        .from(catalogs::Entity)
        .and_where(Expr::col(catalogs::Column::RegistrationId).eq(registration))
        .and_where(Expr::col(catalogs::Column::InventoryComplete).eq(true))
        .to_owned();
    if db.query_one(&inventory).await?.is_some() {
        lock_registration(db, registration, token_hash).await?;
    } else {
        // Before the first complete catalog there is no membership key to
        // pin. Serialize this exceptional case and recheck after waiting.
        guard_registration(db, registration, token_hash, LockType::Update).await?;
        if db.query_one(&inventory).await?.is_none() {
            return Ok(());
        }
    }
    if db
        .query_one(member(registration, Expr::val(session)).lock(LockType::KeyShare))
        .await?
        .is_none()
    {
        return Err(Error::NotFound);
    }
    Ok(())
}

pub(super) fn active_session(
    registration: i64,
    session: sea_orm::sea_query::Expr,
) -> SelectStatement {
    Query::select()
        .expr(Expr::val(1))
        .from(sessions::Entity)
        .and_where(Expr::col(sessions::Column::RegistrationId).eq(registration))
        .and_where(Expr::col(sessions::Column::SessionId).eq(session))
        .and_where(Expr::col(sessions::Column::DeletedAt).is_null())
        .to_owned()
}
