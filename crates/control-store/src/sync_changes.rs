//! Viewer progress is independent of both daemon upload ACKs and socket delivery.
use crate::{
    ControlStore, Error, Result,
    entities::{
        cp_machine_registrations as registrations, cp_members as members,
        cp_realtime_nodes as nodes, cp_realtime_routes as routes, cp_sync_changes as changes,
        cp_sync_watermarks as watermarks,
    },
    policies::{MachineAction, MachinePolicy, TeamAction, TeamPolicy, TeamRole, authorize},
    resource_id, secret_hash,
};
use sea_orm::{
    ConnectionTrait, QueryResult,
    sea_query::{Expr, ExprTrait, Func, JoinType, Order, Query, SelectStatement},
};
use serde_json::{Value, json};

// Start at the verified membership. LEFT joins keep an authorized, empty
// Team distinct from a forbidden Team and include machines before first sync.
// The policy, registration, watermark and optional page share one MVCC view.
fn visible(user: &str, team: &str, machine: Option<&str>) -> Result<SelectStatement> {
    let mut scope = Expr::col((registrations::Entity, registrations::Column::TeamId))
        .equals((members::Entity, members::Column::TeamId))
        .and(Expr::col((registrations::Entity, registrations::Column::Revoked)).not());
    if let Some(machine) = machine {
        scope = scope.and(
            Expr::col((registrations::Entity, registrations::Column::MachineId))
                .eq(resource_id(machine)?),
        );
    }
    let mut query = crate::teams::member_query(user, resource_id(team)?);
    query
        .column((members::Entity, members::Column::Role))
        .column((registrations::Entity, registrations::Column::Id))
        .column((registrations::Entity, registrations::Column::OriginId))
        .column((watermarks::Entity, watermarks::Column::Seq))
        .join(JoinType::LeftJoin, registrations::Entity, scope)
        .join(
            JoinType::LeftJoin,
            watermarks::Entity,
            Expr::col((watermarks::Entity, watermarks::Column::RegistrationId))
                .equals((registrations::Entity, registrations::Column::Id)),
        );
    Ok(query)
}

fn membership(rows: &[QueryResult]) -> Result<TeamRole> {
    rows.first()
        .ok_or(Error::Forbidden)?
        .try_get::<String>("", "role")?
        .parse()
}

fn progress(row: &QueryResult) -> Result<(String, i64)> {
    let registration = row
        .try_get::<Option<i64>>("", "id")?
        .ok_or(Error::NotFound)?;
    let origin = row.try_get::<String>("", "origin_id")?;
    // Keep the internal registration ID off the public wire.
    let epoch = secret_hash(&format!("sync:{registration}:{origin}"));
    Ok((epoch, row.try_get::<Option<i64>>("", "seq")?.unwrap_or(0)))
}

impl ControlStore {
    /// One metadata-only read for an entire Team, including offline machines.
    pub async fn sync_watermarks(&self, user: &str, team: &str) -> Result<Value> {
        let rows = self
            .db
            .query_all(
                visible(user, team, None)?
                    .column((watermarks::Entity, watermarks::Column::RosterSeq))
                    .column((registrations::Entity, registrations::Column::MachineId))
                    .column((registrations::Entity, registrations::Column::Name))
                    .expr_as(
                        Expr::col((nodes::Entity, nodes::Column::Id)).is_not_null(),
                        "online",
                    )
                    .join(
                        JoinType::LeftJoin,
                        routes::Entity,
                        Expr::col((routes::Entity, routes::Column::RegistrationId))
                            .equals((registrations::Entity, registrations::Column::Id)),
                    )
                    .join(
                        JoinType::LeftJoin,
                        nodes::Entity,
                        Expr::col((nodes::Entity, nodes::Column::Id))
                            .equals((routes::Entity, routes::Column::NodeId))
                            .and(
                                Expr::col((nodes::Entity, nodes::Column::LeaseUntil))
                                    .gt(Func::cust("statement_timestamp")),
                            ),
                    )
                    .order_by(
                        (registrations::Entity, registrations::Column::Id),
                        Order::Asc,
                    ),
            )
            .await?;
        authorize(
            &TeamPolicy::new(Some(membership(&rows)?)),
            TeamAction::ReadMachines,
        )?;
        let mut machines = Vec::with_capacity(rows.len());
        for row in rows {
            let Some(id) = row.try_get::<Option<i64>>("", "machine_id")? else {
                continue;
            };
            let (epoch, cursor) = progress(&row)?;
            machines.push(json!({
                "machineId": id.to_string(),
                "epoch": epoch,
                "cursor": cursor.to_string(),
                "rosterSeq": row.try_get::<Option<i64>>("", "roster_seq")?.unwrap_or(0).to_string(),
                "name": row.try_get::<String>("", "name")?,
                "online": row.try_get::<bool>("", "online")?,
            }));
        }
        Ok(json!({"machines": machines}))
    }

    /// Without an offset, return only the baseline watermark. Never advance
    /// through missing entries, including the gap at the end of a short page.
    pub async fn sync_changes(
        &self,
        user: &str,
        team: &str,
        machine: &str,
        after: Option<&str>,
        previous_epoch: Option<&str>,
        limit: u32,
    ) -> Result<Value> {
        if !(1..=256).contains(&limit) {
            return Err(Error::Invalid("invalid sync page size"));
        }
        let after = after
            .map(|value| {
                value
                    .parse::<i64>()
                    .ok()
                    .filter(|_| value.bytes().all(|b| b.is_ascii_digit()))
                    .ok_or(Error::Invalid("invalid sync cursor"))
            })
            .transpose()?;
        let mut query = visible(user, team, Some(machine))?;
        if let Some(after) = after {
            // Apply the limit directly to the indexed suffix, before the
            // outer join. Both timestamps come from PostgreSQL, regardless
            // of which API replica published the update.
            let age = Expr::from(Func::cust("statement_timestamp"))
                .sub(Expr::col(changes::Column::RecordedAt));
            let page = Query::select()
                .columns([changes::Column::Seq, changes::Column::SessionId])
                .expr_as(Func::cust("date_part").arg("epoch").arg(age), "age_seconds")
                .from(changes::Entity)
                .and_where(
                    Expr::col((changes::Entity, changes::Column::RegistrationId))
                        .equals((registrations::Entity, registrations::Column::Id)),
                )
                .and_where(Expr::col(changes::Column::Seq).gt(after))
                .order_by(changes::Column::Seq, Order::Asc)
                .limit(u64::from(limit))
                .to_owned();
            query
                .expr_as(Expr::col(("page", changes::Column::Seq)), "change_seq")
                .column(("page", changes::Column::SessionId))
                .column(("page", "age_seconds"))
                .join_lateral(JoinType::LeftJoin, page, "page", Expr::val(true))
                .order_by(("page", changes::Column::Seq), Order::Asc);
        }
        let rows = self.db.query_all(&query).await?;
        authorize(
            &MachinePolicy::new(Some(membership(&rows)?)),
            MachineAction::Read,
        )?;
        let (epoch, cursor) = progress(&rows[0])?;
        let reset = || {
            json!({
                "epoch": epoch, "cursor": cursor.to_string(), "through": cursor.to_string(),
                "changes": [], "reset": true
            })
        };
        if previous_epoch.is_some_and(|previous| previous != epoch)
            || after.is_some_and(|after| after > cursor)
        {
            return Ok(reset());
        }
        let mut through = after.unwrap_or(cursor);
        let mut changes = Vec::with_capacity(rows.len());
        if through < cursor {
            for row in rows {
                let Some(seq) = row.try_get::<Option<i64>>("", "change_seq")? else {
                    break;
                };
                if Some(seq) != through.checked_add(1) || seq > cursor {
                    return Ok(reset());
                }
                let seconds = row.try_get::<f64>("", "age_seconds")?;
                let mut change =
                    json!({"seq": seq.to_string(), "ageMs": (seconds.max(0.0) * 1000.0) as u64});
                if let Some(id) = row.try_get::<Option<String>>("", "session_id")? {
                    change["sessionId"] = Value::String(id);
                }
                changes.push(change);
                through = seq;
            }
            if through < cursor && changes.len() < limit as usize {
                return Ok(reset());
            }
        }
        Ok(json!({
            "epoch": epoch, "cursor": cursor.to_string(), "through": through.to_string(),
            "changes": changes
        }))
    }
}
