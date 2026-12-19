//! Per-user GitHub App grants. Tokens stay in central storage, never in client settings.
use crate::entities::{
    cp_catalogs as catalogs, cp_github_app_authorizations as grants, cp_login_sessions as sessions,
    cp_machine_registrations as registrations, cp_members as members, cp_users as users,
};
use crate::{ControlStore, Error, Result, now_ms};
use sea_orm::sea_query::{
    Alias, Cond, Expr, ExprTrait, Func, JoinType, OnConflict, Query, SelectStatement,
    extension::postgres::PgExpr,
};
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseTransaction, EntityTrait, QueryFilter, QuerySelect, Set,
    TransactionTrait,
};
use serde::Serialize;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubAppStatus {
    pub authorized: bool,
    pub login: Option<String>,
    pub act_as_you: bool,
}

/// Secret material returned by GitHub; deliberately not serializable or printable.
pub struct GithubAppGrant {
    pub subject: String,
    pub login: String,
    pub access_token: String,
    pub expires_at: Option<i64>,
    pub refresh_token: Option<String>,
    pub refresh_expires_at: Option<i64>,
}

/// Credentials used only by the central server when consuming an enabled grant.
pub struct GithubAppTokens {
    pub access_token: String,
    pub expires_at: Option<i64>,
    pub refresh_token: Option<String>,
    pub refresh_expires_at: Option<i64>,
}

/// Holds the grant row while a single-use refresh token is being rotated.
/// The database lock serializes refreshes across API instances.
pub struct GithubAppAccess {
    pub tokens: GithubAppTokens,
    tx: DatabaseTransaction,
    user_id: String,
}

impl GithubAppAccess {
    /// Save rotated credentials without changing the user's identity or opt-in.
    /// Release the lock before making the repository request.
    pub async fn finish(mut self, refreshed: Option<GithubAppTokens>) -> Result<String> {
        if let Some(tokens) = refreshed {
            grants::Entity::update_many()
                .col_expr(
                    grants::Column::AccessToken,
                    Expr::val(tokens.access_token.clone()),
                )
                .col_expr(grants::Column::ExpiresAt, Expr::val(tokens.expires_at))
                .col_expr(
                    grants::Column::RefreshToken,
                    Expr::val(tokens.refresh_token.clone()),
                )
                .col_expr(
                    grants::Column::RefreshExpiresAt,
                    Expr::val(tokens.refresh_expires_at),
                )
                .filter(grants::Column::UserId.eq(self.user_id))
                .exec(&self.tx)
                .await?;
            self.tokens = tokens;
        }
        self.tx.commit().await?;
        Ok(self.tokens.access_token)
    }
}

impl ControlStore {
    /// Lock an explicitly enabled App grant before using or refreshing it.
    pub async fn github_app_access(
        &self,
        user_id: &str,
        client_id: &str,
    ) -> Result<Option<GithubAppAccess>> {
        let tx = self.db.begin().await?;
        let row = grants::Entity::find_by_id(user_id)
            .filter(grants::Column::ClientId.eq(client_id))
            .filter(grants::Column::ActAsYou.eq(true))
            .lock_exclusive()
            .one(&tx)
            .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        Ok(Some(GithubAppAccess {
            tokens: GithubAppTokens {
                access_token: row.access_token,
                expires_at: row.expires_at,
                refresh_token: row.refresh_token,
                refresh_expires_at: row.refresh_expires_at,
            },
            tx,
            user_id: user_id.to_owned(),
        }))
    }
    pub async fn github_app_status(
        &self,
        user_id: &str,
        client_id: &str,
    ) -> Result<GithubAppStatus> {
        let now = now_ms();
        let row = grants::Entity::find_by_id(user_id)
            .filter(grants::Column::ClientId.eq(client_id))
            .one(&self.db)
            .await?;
        let Some(row) = row else {
            return Ok(GithubAppStatus::default());
        };
        let authorized = row.expires_at.is_none_or(|expiry| expiry > now)
            || (row.refresh_token.is_some()
                && row.refresh_expires_at.is_some_and(|expiry| expiry > now));
        Ok(GithubAppStatus {
            authorized,
            login: Some(row.login),
            act_as_you: authorized && row.act_as_you,
        })
    }
    /// Callback must still belong to its original active browser session at commit time.
    pub async fn save_github_app_grant(
        &self,
        user_id: &str,
        session_id: &str,
        client_id: &str,
        grant: GithubAppGrant,
    ) -> Result<()> {
        let tx = self.db.begin().await?;
        users::Entity::find_by_id(user_id)
            .filter(users::Column::Disabled.eq(false))
            .filter(users::Column::EmailVerified.eq(true))
            .lock_shared()
            .select_only()
            .column(users::Column::Id)
            .into_tuple::<String>()
            .one(&tx)
            .await?
            .ok_or(Error::Unauthorized)?;
        sessions::Entity::find_by_id(session_id)
            .filter(sessions::Column::UserId.eq(user_id))
            .filter(sessions::Column::Revoked.eq(false))
            .filter(sessions::Column::ExpiresAt.gt(now_ms()))
            .lock_shared()
            .select_only()
            .column(sessions::Column::Id)
            .into_tuple::<String>()
            .one(&tx)
            .await?
            .ok_or(Error::Unauthorized)?;
        grants::Entity::insert(grants::ActiveModel {
            user_id: Set(user_id.into()),
            client_id: Set(client_id.into()),
            subject: Set(grant.subject),
            login: Set(grant.login),
            access_token: Set(grant.access_token),
            expires_at: Set(grant.expires_at),
            refresh_token: Set(grant.refresh_token),
            refresh_expires_at: Set(grant.refresh_expires_at),
            ..Default::default()
        })
        .on_conflict(
            OnConflict::column(grants::Column::UserId)
                .update_columns([
                    grants::Column::ClientId,
                    grants::Column::Subject,
                    grants::Column::Login,
                    grants::Column::AccessToken,
                    grants::Column::ExpiresAt,
                    grants::Column::RefreshToken,
                    grants::Column::RefreshExpiresAt,
                ])
                .value(grants::Column::ActAsYou, false)
                .to_owned(),
        )
        .exec_without_returning(&tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }
    pub async fn set_github_act_as_you(
        &self,
        user_id: &str,
        client_id: &str,
        enabled: bool,
    ) -> Result<()> {
        let now = now_ms();
        let mut query = grants::Entity::update_many()
            .col_expr(grants::Column::ActAsYou, Expr::val(enabled))
            .filter(grants::Column::UserId.eq(user_id))
            .filter(grants::Column::ClientId.eq(client_id));
        if enabled {
            query = query.filter(
                Cond::any()
                    .add(grants::Column::ExpiresAt.is_null())
                    .add(grants::Column::ExpiresAt.gt(now))
                    .add(
                        Cond::all()
                            .add(grants::Column::RefreshToken.is_not_null())
                            .add(Expr::from(Func::coalesce([
                                grants::Column::RefreshExpiresAt.gt(now),
                                Expr::val(false),
                            ]))),
                    ),
            );
        }
        let result = query.exec(&self.db).await?;
        if enabled && result.rows_affected == 0 {
            return Err(Error::Invalid("GitHub App authorization is required"));
        }
        Ok(())
    }

    /// Users with an enabled App grant whose Team has a live catalog matching this branch.
    pub async fn github_app_branch_user_ids(
        &self,
        client_id: &str,
        repository: &str,
        head_owner: &str,
        branch: &str,
    ) -> Result<Vec<String>> {
        let query =
            github_app_branch_users_query(client_id, repository, head_owner, branch, now_ms());
        self.db
            .query_all(&query)
            .await?
            .into_iter()
            .map(|row| Ok(row.try_get::<String>("", "user_id")?))
            .collect()
    }
}

fn github_app_branch_users_query(
    client_id: &str,
    repository: &str,
    head_owner: &str,
    branch: &str,
    now: i64,
) -> SelectStatement {
    let branches = Func::coalesce([
        Expr::col((catalogs::Entity, catalogs::Column::Snapshot)).get_json_field("githubBranches"),
        Expr::val("[]").cast_as(Alias::new("jsonb")),
    ]);
    let repositories = Func::coalesce([
        Expr::col(Alias::new("b")).get_json_field("repositories"),
        Expr::val("[]").cast_as(Alias::new("jsonb")),
    ]);
    let branch_match = Query::select()
        .expr(Expr::val(1_i32))
        .from_function(
            Func::cust("jsonb_array_elements").arg(branches),
            Alias::new("b"),
        )
        .from_function(
            Func::cust("jsonb_array_elements").arg(repositories),
            Alias::new("r"),
        )
        .and_where(
            Func::lower(Expr::col(Alias::new("r")).cast_json_field("repository"))
                .eq(repository.to_ascii_lowercase()),
        )
        .and_where(
            Func::lower(Func::cust("split_part").args([
                Expr::col(Alias::new("r")).cast_json_field("headRepository"),
                Expr::val("/"),
                Expr::val(1_i32),
            ]))
            .eq(head_owner.to_ascii_lowercase()),
        )
        .and_where(
            Expr::col(Alias::new("r"))
                .cast_json_field("branch")
                .eq(branch),
        )
        .to_owned();
    let usable_grant = Cond::any()
        .add(Expr::col((grants::Entity, grants::Column::ExpiresAt)).is_null())
        .add(Expr::col((grants::Entity, grants::Column::ExpiresAt)).gt(now))
        .add(
            Cond::all()
                .add(Expr::col((grants::Entity, grants::Column::RefreshToken)).is_not_null())
                .add(Expr::col((grants::Entity, grants::Column::RefreshExpiresAt)).gt(now)),
        );
    Query::select()
        .distinct()
        .column((grants::Entity, grants::Column::UserId))
        .from(grants::Entity)
        .join(
            JoinType::InnerJoin,
            members::Entity,
            Expr::col((members::Entity, members::Column::UserId))
                .equals((grants::Entity, grants::Column::UserId)),
        )
        .join(
            JoinType::InnerJoin,
            registrations::Entity,
            Expr::col((registrations::Entity, registrations::Column::TeamId))
                .equals((members::Entity, members::Column::TeamId)),
        )
        .join(
            JoinType::InnerJoin,
            catalogs::Entity,
            Expr::col((catalogs::Entity, catalogs::Column::RegistrationId))
                .equals((registrations::Entity, registrations::Column::Id)),
        )
        .and_where(Expr::col((grants::Entity, grants::Column::ClientId)).eq(client_id))
        .and_where(Expr::col((grants::Entity, grants::Column::ActAsYou)).eq(true))
        .cond_where(usable_grant)
        .and_where(Expr::col((registrations::Entity, registrations::Column::Revoked)).eq(false))
        .and_where(Expr::exists(branch_match))
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use sea_orm::sea_query::PostgresQueryBuilder;

    #[test]
    fn branch_users_query_matches_catalog_branches_with_typed_identifiers() {
        let sql = github_app_branch_users_query(
            "client",
            "Upstream/Project",
            "Octocat",
            "feat/webhooks",
            1_000,
        )
        .to_string(PostgresQueryBuilder);
        assert!(str::contains(
            &sql,
            "\"cp_github_app_authorizations\".\"user_id\""
        ));
        assert!(str::contains(&sql, "jsonb_array_elements"));
        assert!(str::contains(&sql, "split_part"));
        assert!(str::contains(&sql, "upstream/project"));
        assert!(str::contains(&sql, "octocat"));
        assert!(str::contains(&sql, "feat/webhooks"));
    }
}
