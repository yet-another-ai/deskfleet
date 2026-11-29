use crate::entities::{
    cp_identity_challenges as challenges, cp_login_attempts as attempts, cp_login_codes as codes,
    cp_login_sessions as sessions, cp_peers as peers, cp_push_subscriptions as push_subscriptions,
    cp_users as users,
};
use crate::{
    AuthSession, ControlStore, Error, Result, now_ms, one_query, secret, secret_hash, timestamp,
};
use deskfleet_protocol::control::{PeerAuthorization, User};
use sea_orm::sea_query::{Alias, Expr, ExprTrait, JoinType, Query};
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect, Set,
    TransactionTrait,
};
use serde_json::{Value, json};

/// Idle lifetime of an interactive login session before expiry, in days.
pub const LOGIN_SESSION_LIFETIME_DAYS: i64 = 30;
/// Idle lifetime of an interactive login session before expiry, in milliseconds.
pub const LOGIN_SESSION_LIFETIME_MS: i64 = LOGIN_SESSION_LIFETIME_DAYS * 24 * 60 * 60 * 1000;
/// Minimum elapsed time before HTTP authentication extends `expires_at` in PostgreSQL.
const HTTP_RENEWAL_INTERVAL_MS: i64 = 24 * 60 * 60 * 1000;
/// Minimum elapsed time before a long-lived client WebSocket heartbeat extends `expires_at`.
/// Longer than `HTTP_RENEWAL_INTERVAL_MS` so browser HTTP requests renew first and refresh
/// the HttpOnly session cookie instead of losing the race to a silent WebSocket tick.
const SOCKET_RENEWAL_INTERVAL_MS: i64 = 2 * 24 * 60 * 60 * 1000;

fn renewal_cutoff(now: i64, interval_ms: i64) -> i64 {
    now.saturating_add(LOGIN_SESSION_LIFETIME_MS.saturating_sub(interval_ms))
}

fn next_renewal_expiry(expires_at: i64, now: i64, interval_ms: i64) -> Option<i64> {
    if expires_at <= now || expires_at > renewal_cutoff(now, interval_ms) {
        return None;
    }
    Some(now.saturating_add(LOGIN_SESSION_LIFETIME_MS))
}

impl ControlStore {
    pub async fn new_session(&self, user_id: &str) -> Result<Value> {
        self.new_session_at_version(user_id, None).await
    }
    pub async fn new_session_at_version(
        &self,
        user_id: &str,
        version: Option<i64>,
    ) -> Result<Value> {
        self.new_session_checked(user_id, version, None).await
    }
    /// Establish an OAuth session only if no credential revocation followed its start.
    pub async fn new_session_at_generation(&self, user_id: &str, generation: i64) -> Result<Value> {
        self.new_session_checked(user_id, None, Some(generation))
            .await
    }
    pub async fn authentication_generation(&self) -> Result<i64> {
        let tx = self.db.begin().await?;
        super::lock_authentication_generation(&tx).await?;
        let generation = one_query(
            &tx,
            Query::select().expr_as(
                super::next_authentication_generation(),
                Alias::new("generation"),
            ),
        )
        .await?
        .try_get("", "generation")?;
        tx.commit().await?;
        Ok(generation)
    }
    async fn new_session_checked(
        &self,
        user_id: &str,
        version: Option<i64>,
        generation: Option<i64>,
    ) -> Result<Value> {
        let tx = self.db.begin().await?;
        let row = users::Entity::find_by_id(user_id)
            .filter(users::Column::Disabled.eq(false))
            .filter(users::Column::EmailVerified.eq(true))
            .lock_shared()
            .one(&tx)
            .await?
            .ok_or(Error::Unauthorized)?;
        if version.is_some_and(|v| row.credential_version != v)
            || generation.is_some_and(|v| row.authentication_generation > v)
        {
            return Err(Error::Unauthorized);
        }
        let token = secret();
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_ms();
        let expires = now.saturating_add(LOGIN_SESSION_LIFETIME_MS);
        sessions::Entity::insert(sessions::ActiveModel {
            id: Set(id.clone()),
            user_id: Set(user_id.into()),
            device_id: Set(id.clone()),
            token_hash: Set(secret_hash(&token)),
            created_at: Set(now),
            authenticated_at: Set(now),
            expires_at: Set(expires),
            ..Default::default()
        })
        .exec_without_returning(&tx)
        .await?;
        let user = super::user(&row);
        tx.commit().await?;
        Ok(json!({"token":token,"user":user,"sessionId":id,"expiresAt":timestamp(expires)}))
    }
    /// Authenticate an active login token and extend its sliding expiry once per renewal interval.
    pub async fn authenticate(&self, token: &str) -> Result<AuthSession> {
        self.active_login(
            sessions::Column::TokenHash.eq(secret_hash(token)),
            Some(HTTP_RENEWAL_INTERVAL_MS),
        )
        .await
    }
    /// Resolve a trusted service delegation against the current login and account state
    /// without extending the user's interactive session expiry.
    pub async fn delegated_login(&self, login_id: &str) -> Result<AuthSession> {
        self.active_login(
            Expr::col((sessions::Entity, sessions::Column::Id)).eq(login_id),
            None,
        )
        .await
    }
    async fn active_login(
        &self,
        predicate: Expr,
        renew_interval_ms: Option<i64>,
    ) -> Result<AuthSession> {
        let now = now_ms();
        let row = self
            .db
            .query_one(
                active_session_query(now)
                    .columns([
                        (sessions::Entity, sessions::Column::Id),
                        (sessions::Entity, sessions::Column::DeviceId),
                        (sessions::Entity, sessions::Column::ExpiresAt),
                    ])
                    .expr_as(
                        Expr::col((users::Entity, users::Column::Id)),
                        Alias::new("user_id"),
                    )
                    .columns([
                        (users::Entity, users::Column::Name),
                        (users::Entity, users::Column::Email),
                    ])
                    .and_where(predicate),
            )
            .await?
            .ok_or(Error::Unauthorized)?;
        let id: String = row.try_get("", "id")?;
        let stored_expires_at: i64 = row.try_get("", "expires_at")?;
        let (expires_at, renewed) = match renew_interval_ms {
            Some(interval_ms) => {
                self.maybe_extend_session(&id, stored_expires_at, now, interval_ms)
                    .await?
            }
            None => (stored_expires_at, false),
        };
        Ok(AuthSession {
            id,
            device_id: row.try_get("", "device_id")?,
            user: User {
                id: row.try_get("", "user_id")?,
                name: row.try_get("", "name")?,
                email: row.try_get("", "email")?,
            },
            expires_at,
            renewed,
        })
    }
    pub async fn session_is_active(&self, id: &str) -> Result<bool> {
        Ok(self
            .db
            .query_one(
                active_session_query(now_ms())
                    .column((sessions::Entity, sessions::Column::Id))
                    .and_where(Expr::col((sessions::Entity, sessions::Column::Id)).eq(id)),
            )
            .await?
            .is_some())
    }
    /// Verify a live client socket's login session and extend its sliding expiry when due.
    pub async fn keep_session_active(&self, id: &str) -> Result<bool> {
        let now = now_ms();
        let Some(row) = self
            .db
            .query_one(
                active_session_query(now)
                    .column((sessions::Entity, sessions::Column::ExpiresAt))
                    .and_where(Expr::col((sessions::Entity, sessions::Column::Id)).eq(id)),
            )
            .await?
        else {
            return Ok(false);
        };
        let expires_at: i64 = row.try_get("", "expires_at")?;
        let _ = self
            .maybe_extend_session(id, expires_at, now, SOCKET_RENEWAL_INTERVAL_MS)
            .await?;
        Ok(true)
    }
    async fn maybe_extend_session(
        &self,
        session_id: &str,
        expires_at: i64,
        now: i64,
        interval_ms: i64,
    ) -> Result<(i64, bool)> {
        let Some(new_expires) = next_renewal_expiry(expires_at, now, interval_ms) else {
            return Ok((expires_at, false));
        };
        let renew_before = renewal_cutoff(now, interval_ms);
        let result = self
            .db
            .execute(
                Query::update()
                    .table(sessions::Entity)
                    .value(sessions::Column::ExpiresAt, new_expires)
                    .and_where(sessions::Column::Id.eq(session_id))
                    .and_where(sessions::Column::Revoked.eq(false))
                    .and_where(sessions::Column::ExpiresAt.gt(now))
                    .and_where(sessions::Column::ExpiresAt.lte(renew_before)),
            )
            .await?;
        if result.rows_affected() == 1 {
            Ok((new_expires, true))
        } else {
            Ok((expires_at, false))
        }
    }
    pub async fn recent_authentication(&self, id: &str) -> Result<bool> {
        Ok(sessions::Entity::find_by_id(id)
            .filter(sessions::Column::Revoked.eq(false))
            .filter(sessions::Column::ExpiresAt.gt(now_ms()))
            .filter(sessions::Column::AuthenticatedAt.gt(now_ms() - 600_000))
            .one(&self.db)
            .await?
            .is_some())
    }
    pub async fn refresh_authentication(&self, id: &str, version: i64) -> Result<()> {
        let now = now_ms();
        let result = self
            .db
            .execute(
                Query::update()
                    .table(sessions::Entity)
                    .value(sessions::Column::AuthenticatedAt, now)
                    .from(users::Entity)
                    .and_where(Expr::col((sessions::Entity, sessions::Column::Id)).eq(id))
                    .and_where(
                        Expr::col((users::Entity, users::Column::Id))
                            .eq(Expr::col((sessions::Entity, sessions::Column::UserId))),
                    )
                    .and_where(users::Column::Disabled.eq(false))
                    .and_where(users::Column::CredentialVersion.eq(version))
                    .and_where(sessions::Column::Revoked.eq(false))
                    .and_where(sessions::Column::ExpiresAt.gt(now)),
            )
            .await?;
        if result.rows_affected() != 1 {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }
    pub async fn login_sessions(&self, user_id: &str, current: &str) -> Result<Vec<Value>> {
        Ok(sessions::Entity::find().filter(sessions::Column::UserId.eq(user_id)).filter(sessions::Column::Revoked.eq(false))
            .filter(sessions::Column::ExpiresAt.gt(now_ms())).order_by_desc(sessions::Column::CreatedAt).all(&self.db).await?
            .into_iter().map(|row| json!({"current":row.id==current,"id":row.id,"deviceId":row.device_id,"createdAt":timestamp(row.created_at),"expiresAt":timestamp(row.expires_at)})).collect())
    }
    pub async fn logout(&self, id: &str) -> Result<()> {
        let tx = self.db.begin().await?;
        sessions::Entity::update_many()
            .col_expr(sessions::Column::Revoked, Expr::val(true))
            .filter(sessions::Column::Id.eq(id))
            .exec(&tx)
            .await?;
        push_subscriptions::Entity::delete_many()
            .filter(push_subscriptions::Column::LoginSessionId.eq(id))
            .exec(&tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }
    pub async fn revoke_user_sessions(
        &self,
        user_id: &str,
        session_id: Option<&str>,
    ) -> Result<Vec<PeerAuthorization>> {
        let tx = self.db.begin().await?;
        if session_id.is_none() {
            super::lock_authentication_generation(&tx).await?;
        }
        users::Entity::find_by_id(user_id)
            .lock_exclusive()
            .select_only()
            .column(users::Column::Id)
            .into_tuple::<String>()
            .one(&tx)
            .await?
            .ok_or(Error::NotFound)?;
        let mut update = sessions::Entity::update_many()
            .col_expr(sessions::Column::Revoked, Expr::val(true))
            .filter(sessions::Column::UserId.eq(user_id))
            .filter(sessions::Column::Revoked.eq(false));
        let mut delete_push = push_subscriptions::Entity::delete_many()
            .filter(push_subscriptions::Column::UserId.eq(user_id));
        if let Some(id) = session_id {
            update = update.filter(sessions::Column::Id.eq(id));
            delete_push = delete_push.filter(push_subscriptions::Column::LoginSessionId.eq(id));
        }
        update.exec(&tx).await?;
        delete_push.exec(&tx).await?;
        if session_id.is_none() {
            // Outstanding native codes and login ceremonies must not recreate a
            // session after the owner has explicitly revoked every session.
            users::Entity::update_many()
                .col_expr(
                    users::Column::CredentialVersion,
                    Expr::col(users::Column::CredentialVersion).add(1),
                )
                .col_expr(
                    users::Column::AuthenticationGeneration,
                    super::next_authentication_generation(),
                )
                .filter(users::Column::Id.eq(user_id))
                .exec(&tx)
                .await?;
            codes::Entity::delete_many()
                .filter(codes::Column::UserId.eq(user_id))
                .exec(&tx)
                .await?;
            challenges::Entity::delete_many()
                .filter(challenges::Column::UserId.eq(user_id))
                .exec(&tx)
                .await?;
        }
        let mut update = peers::Entity::update_many()
            .col_expr(peers::Column::Revoked, Expr::val(true))
            .filter(peers::Column::UserId.eq(user_id))
            .filter(peers::Column::Revoked.eq(false));
        if let Some(id) = session_id {
            update = update.filter(peers::Column::LoginSessionId.eq(id));
        }
        let peers = update
            .exec_with_returning(&tx)
            .await?
            .into_iter()
            .map(|row| serde_json::from_value(row.grant_json))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        tx.commit().await?;
        Ok(peers)
    }
    pub async fn save_login_attempt(&self, state: &str, record: Value) -> Result<()> {
        attempts::Entity::insert(attempts::ActiveModel {
            state_hash: Set(secret_hash(state)),
            record: Set(record),
            expires_at: Set(now_ms() + 600_000),
        })
        .exec_without_returning(&self.db)
        .await?;
        Ok(())
    }
    pub async fn consume_login_attempt(&self, state: &str) -> Result<Value> {
        Ok(attempts::Entity::delete_many()
            .filter(attempts::Column::StateHash.eq(secret_hash(state)))
            .filter(attempts::Column::ExpiresAt.gt(now_ms()))
            .exec_with_returning(&self.db)
            .await?
            .into_iter()
            .next()
            .ok_or(Error::Unauthorized)?
            .record)
    }
    pub async fn new_login_code(&self, user_id: &str, verifier_hash: &str) -> Result<String> {
        let code = secret();
        let query = Query::select()
            .expr(Expr::val(secret_hash(&code)))
            .column(users::Column::Id)
            .expr(Expr::val(verifier_hash))
            .column(users::Column::CredentialVersion)
            .expr(Expr::val(now_ms() + 60_000))
            .from(users::Entity)
            .and_where(users::Column::Id.eq(user_id))
            .and_where(users::Column::Disabled.eq(false))
            .and_where(users::Column::EmailVerified.eq(true))
            .to_owned();
        let result = self
            .db
            .execute(
                Query::insert()
                    .into_table(codes::Entity)
                    .columns([
                        codes::Column::CodeHash,
                        codes::Column::UserId,
                        codes::Column::VerifierHash,
                        codes::Column::CredentialVersion,
                        codes::Column::ExpiresAt,
                    ])
                    .select_from(query)
                    .expect("login code insert has five selected columns"),
            )
            .await?;
        if result.rows_affected() != 1 {
            return Err(Error::Unauthorized);
        }
        Ok(code)
    }
    pub async fn new_login_code_for_session(
        &self,
        user_id: &str,
        session_id: &str,
        verifier_hash: &str,
    ) -> Result<String> {
        let tx = self.db.begin().await?;
        let row = users::Entity::find_by_id(user_id)
            .filter(users::Column::Disabled.eq(false))
            .filter(users::Column::EmailVerified.eq(true))
            .lock_exclusive()
            .one(&tx)
            .await?
            .ok_or(Error::NotFound)?;
        sessions::Entity::find_by_id(session_id)
            .filter(sessions::Column::UserId.eq(user_id))
            .filter(sessions::Column::Revoked.eq(false))
            .filter(sessions::Column::ExpiresAt.gt(now_ms()))
            .filter(sessions::Column::AuthenticatedAt.gt(now_ms() - 600_000))
            .lock_shared()
            .select_only()
            .column(sessions::Column::Id)
            .into_tuple::<String>()
            .one(&tx)
            .await?
            .ok_or(Error::Unauthorized)?;
        let code = secret();
        codes::Entity::insert(codes::ActiveModel {
            code_hash: Set(secret_hash(&code)),
            user_id: Set(user_id.into()),
            verifier_hash: Set(verifier_hash.into()),
            credential_version: Set(row.credential_version),
            expires_at: Set(now_ms() + 60_000),
        })
        .exec_without_returning(&tx)
        .await?;
        tx.commit().await?;
        Ok(code)
    }
    pub async fn exchange_login_code(&self, code: &str, verifier: &str) -> Result<Value> {
        let row = codes::Entity::delete_many()
            .filter(codes::Column::CodeHash.eq(secret_hash(code)))
            .filter(codes::Column::ExpiresAt.gt(now_ms()))
            .filter(codes::Column::VerifierHash.eq(secret_hash(verifier)))
            .exec_with_returning(&self.db)
            .await?
            .into_iter()
            .next()
            .ok_or(Error::Unauthorized)?;
        self.new_session_at_version(&row.user_id, Some(row.credential_version))
            .await
    }
}

fn active_session_query(now: i64) -> sea_orm::sea_query::SelectStatement {
    Query::select()
        .from(sessions::Entity)
        .join(
            JoinType::InnerJoin,
            users::Entity,
            Expr::col((users::Entity, users::Column::Id))
                .eq(Expr::col((sessions::Entity, sessions::Column::UserId))),
        )
        .and_where(sessions::Column::Revoked.eq(false))
        .and_where(sessions::Column::ExpiresAt.gt(now))
        .and_where(users::Column::Disabled.eq(false))
        .and_where(users::Column::EmailVerified.eq(true))
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renewal_triggers_only_after_elapsed_interval_for_unexpired_sessions() {
        let now = 1_700_000_000_000_i64;
        let fresh_expiry = now + LOGIN_SESSION_LIFETIME_MS;
        assert_eq!(
            next_renewal_expiry(fresh_expiry, now, HTTP_RENEWAL_INTERVAL_MS),
            None
        );

        let before_http_cutoff = now + LOGIN_SESSION_LIFETIME_MS - HTTP_RENEWAL_INTERVAL_MS + 1;
        assert_eq!(
            next_renewal_expiry(before_http_cutoff, now, HTTP_RENEWAL_INTERVAL_MS),
            None
        );

        let at_http_cutoff = now + LOGIN_SESSION_LIFETIME_MS - HTTP_RENEWAL_INTERVAL_MS;
        assert_eq!(
            next_renewal_expiry(at_http_cutoff, now, HTTP_RENEWAL_INTERVAL_MS),
            Some(now + LOGIN_SESSION_LIFETIME_MS)
        );
        // Socket renewal waits longer so browser HTTP traffic refreshes cookies first.
        assert_eq!(
            next_renewal_expiry(at_http_cutoff, now, SOCKET_RENEWAL_INTERVAL_MS),
            None
        );

        let at_socket_cutoff = now + LOGIN_SESSION_LIFETIME_MS - SOCKET_RENEWAL_INTERVAL_MS;
        assert_eq!(
            next_renewal_expiry(at_socket_cutoff, now, SOCKET_RENEWAL_INTERVAL_MS),
            Some(now + LOGIN_SESSION_LIFETIME_MS)
        );

        assert_eq!(
            next_renewal_expiry(now, now, HTTP_RENEWAL_INTERVAL_MS),
            None
        );
        assert_eq!(
            next_renewal_expiry(now - 1, now, HTTP_RENEWAL_INTERVAL_MS),
            None
        );
    }
}
