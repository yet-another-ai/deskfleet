//! Production Hub transitions with the inbox poll and heartbeat driven by ITF.
use super::*;
use crate::hub::outbox::testing as sockets;
use deskfleet_control_store::{MachineRegistration, now_ms, timestamp};
use deskfleet_protocol::control::{PeerTarget, PeerTransport};
use futures_util::FutureExt;
use sea_orm::{ConnectionTrait, Database};
use serde_json::json;
use uuid::Uuid;

mod grants;
mod inbox;
#[path = "../../../../../scripts/quint-traces.rs"]
mod itf;
mod routes;
mod rpc;

async fn replay_pg(model: &str, mut run: impl AsyncFnMut(&ControlStore, &[Value])) {
    if std::env::var_os("DESKFLEET_QUINT_TRACES").is_none() {
        return;
    }
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let admin = Database::connect(&url).await.unwrap();
    let schema = format!("quint_{}", Uuid::new_v4().simple());
    admin
        .execute_unprepared(&format!("CREATE SCHEMA {schema}"))
        .await
        .unwrap();
    let separator = if url.contains('?') { '&' } else { '?' };
    let store = ControlStore::connect(&format!("{url}{separator}options=-csearch_path%3D{schema}"))
        .await
        .unwrap();
    let outcome = std::panic::AssertUnwindSafe(itf::replay(model, async |states| {
        tokio::time::timeout(Duration::from_secs(10), run(&store, states))
            .await
            .unwrap();
    }))
    .catch_unwind()
    .await;
    store.close().await.unwrap();
    admin
        .execute_unprepared(&format!("DROP SCHEMA {schema} CASCADE"))
        .await
        .unwrap();
    admin.close().await.unwrap();
    if let Err(error) = outcome {
        std::panic::resume_unwind(error);
    }
}

const N1: &str = "00000000-0000-4000-8000-000000000001";
const N2: &str = "00000000-0000-4000-8000-000000000002";

async fn node(store: &ControlStore, id: &str) -> Hub {
    store.register_node(id).await.unwrap();
    Hub {
        cluster: Some(Cluster {
            store: store.clone(),
            id: id.into(),
            healthy: Arc::new(AtomicBool::new(true)),
            stopped: Arc::new(AtomicBool::new(false)),
        }),
        ..Hub::default()
    }
}

async fn registration(store: &ControlStore) -> (MachineRegistration, PeerActor) {
    let user = store
        .verified_user(&format!("{}@fixture.test", Uuid::new_v4()), "Owner")
        .await
        .unwrap();
    let team = store.create_team(&user.id, "Replay").await.unwrap();
    let (machine, _) = store
        .enroll(
            &user.id,
            &team.id,
            "Machine",
            &Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &user.id,
        )
        .await
        .unwrap();
    (machine, actor(store, user.id).await)
}

async fn actor(store: &ControlStore, user_id: String) -> PeerActor {
    let login = store.new_session(&user_id).await.unwrap();
    PeerActor {
        kind: "user".into(),
        user_id,
        device_id: login["sessionId"].as_str().unwrap().into(),
        source_machine: None,
    }
}

fn grant(
    machine: &MachineRegistration,
    actor: &PeerActor,
    id: &str,
    transport: PeerTransport,
    expires: i64,
) -> PeerAuthorization {
    PeerAuthorization {
        peer_id: id.into(),
        server_id: "server".into(),
        team_id: machine.team_id.clone(),
        actor: actor.clone(),
        target_machine: PeerTarget {
            id: machine.machine_id.clone(),
            origin_id: machine.origin_id.clone(),
            local_machine_id: machine.local_machine_id.clone(),
        },
        purpose: "agent".into(),
        transport,
        actions: vec!["agent:read".into()],
        issued_at: timestamp(now_ms()),
        expires_at: timestamp(expires),
    }
}

#[derive(sea_orm::DeriveIden)]
enum CpPeers {
    Table,
    Id,
    ExpiresAt,
}

// Advance just this row's deadline without sleeping or touching the shared clock.
async fn expire(store: &ControlStore, peer: &str) {
    use sea_orm::sea_query::{Expr, ExprTrait, Query};
    let updated = store
        .database()
        .execute(
            Query::update()
                .table(CpPeers::Table)
                .value(CpPeers::ExpiresAt, now_ms() - 1)
                .and_where(Expr::col(CpPeers::Id).eq(peer)),
        )
        .await
        .unwrap();
    assert_eq!(updated.rows_affected(), 1);
}

fn request(id: &str) -> ControlMessage {
    ControlMessage::Request {
        id: id.into(),
        method: "catalogList".into(),
        params: json!({}),
        actor: None,
    }
}
