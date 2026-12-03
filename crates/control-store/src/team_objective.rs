//! Objective state is scoped to the originating conversation. A compare-and-swap
//! prevents concurrent result wakes from committing two versions of the plan.
use crate::session_exchanges::SessionExchange;
use crate::{ControlStore, Result, entities::cp_session_exchanges as entries, now_ms, resource_id};
use sea_orm::sea_query::Expr;
use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect};

pub const TEAM_OBJECTIVE: &str = "objective";

impl ControlStore {
    pub async fn team_objectives(
        &self,
        team: &str,
        user: &str,
        owner: &str,
        before: Option<&str>,
    ) -> Result<Vec<SessionExchange>> {
        use entries::Column as C;
        let mut q = entries::Entity::find()
            .filter(C::TeamId.eq(resource_id(team)?))
            .filter(C::UserId.eq(user))
            .filter(C::OwnerKey.eq(owner))
            .filter(C::RecipientKey.eq(TEAM_OBJECTIVE));
        if let Some(before) = before {
            q = q.filter(C::Id.lt(before));
        }
        Ok(q.order_by_desc(C::Id).limit(50).all(&self.db).await?)
    }
    pub async fn update_team_objective(&self, row: &SessionExchange, next: String) -> Result<bool> {
        use entries::Column as C;
        let prior = match &row.answer {
            Some(prior) => C::Answer.eq(prior),
            None => C::Answer.is_null(),
        };
        let changed = entries::Entity::update_many()
            .filter(C::Id.eq(&row.id))
            .filter(C::TeamId.eq(row.team_id))
            .filter(C::UserId.eq(&row.user_id))
            .filter(C::OwnerKey.eq(&row.owner_key))
            .filter(C::RecipientKey.eq(TEAM_OBJECTIVE))
            .filter(prior)
            .col_expr(C::Answer, Expr::val(next))
            .col_expr(C::UpdatedAt, Expr::val(now_ms()))
            .exec(&self.db)
            .await?;
        Ok(changed.rows_affected == 1)
    }
}
