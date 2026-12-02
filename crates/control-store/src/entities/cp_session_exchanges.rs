use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "cp_session_exchanges")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: String,
    pub team_id: i64,
    pub user_id: String,
    pub owner_key: String,
    pub recipient_key: String,
    pub binding: Json,
    pub answer: Option<String>,
    pub superseded_by: Option<String>,
    pub delivered: bool,
    pub returned: bool,
    pub retained: bool,
    pub waiting_turn_id: Option<String>,
    pub waiting_input_id: Option<String>,
    pub failure: Option<String>,
    pub updated_at: i64,
}

#[derive(Clone, Copy, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
