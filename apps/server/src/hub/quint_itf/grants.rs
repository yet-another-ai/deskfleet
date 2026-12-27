use super::*;
use deskfleet_control_store::{PeerCandidateState, PeerOfferState};
use sea_orm::sea_query::{Expr, ExprTrait, Query};

#[tokio::test]
async fn grant_lifecycle() {
    replay_pg("grant_lifecycle", run).await;
}

async fn run(store: &ControlStore, states: &[Value]) {
    let (machine, owner) = registration(store).await;
    let email = format!("{}@fixture.test", Uuid::new_v4());
    let user = store.verified_user(&email, "Member").await.unwrap();
    let invite = store
        .invite(&owner.user_id, &machine.team_id, &email, "member")
        .await
        .unwrap();
    store
        .accept_invite(&user.id, invite["token"].as_str().unwrap())
        .await
        .unwrap();
    let actors = HashMap::from([("u1", owner), ("u2", actor(store, user.id).await)]);
    let ids = HashMap::from([
        ("p1", Uuid::new_v4().to_string()),
        ("p2", Uuid::new_v4().to_string()),
    ]);
    let expires = now_ms() + 3_600_000;
    let hub = node(store, N1).await;
    let mut messages = None;
    for state in states {
        let key = state["target"].as_str().unwrap();
        let id = ids.get(key).map_or("", String::as_str);
        let expected = &state["grant"][key];
        match state["op"].as_str().unwrap() {
            "init" | "signaling_up" => {
                let (sender, socket) = sockets::channel(2);
                hub.add_daemon(
                    &machine.id,
                    &machine.team_id,
                    &machine.machine_id,
                    "link",
                    sender,
                    watch::channel(None).0,
                )
                .await
                .unwrap();
                messages = Some(socket);
            }
            "signaling_down" => {
                assert!(hub.remove_daemon(&machine.id, "link").await);
                messages = None;
            }
            "request_with" | "resume_page" => {
                let actor = &actors[expected["actor"].as_str().unwrap()];
                let transport = serde_json::from_value(expected["transport"].clone()).unwrap();
                let auth = grant(&machine, actor, id, transport, expires);
                store
                    .reserve_peer(&auth, &actor.device_id, expires)
                    .await
                    .unwrap();
            }
            "activate_as" => store.activate_peer(id).await.unwrap(),
            "lapse_as" | "authorization_due_as" => {
                expire(store, id).await;
                assert!(matches!(
                    store.activate_peer(id).await,
                    Err(deskfleet_control_store::Error::NotFound)
                ));
            }
            "submit_offer_as" => {
                let offer = expected["offer"].as_str().unwrap();
                assert_eq!(
                    store
                        .prepare_peer_offer(id, offer, &json!({}))
                        .await
                        .unwrap(),
                    PeerOfferState::Start
                );
                assert!(matches!(
                    store.prepare_peer_offer(id, "changed", &json!({})).await,
                    Err(deskfleet_control_store::Error::Invalid(
                        "peer descriptions and options are immutable"
                    ))
                ));
            }
            "duplicate_as" => {
                let result = store
                    .prepare_peer_offer(id, expected["offer"].as_str().unwrap(), &json!({}))
                    .await;
                if expected["sealed"] == true {
                    assert!(result.is_err());
                } else if expected["answer"] == "" {
                    assert_eq!(result.unwrap(), PeerOfferState::Waiting);
                } else {
                    assert_eq!(result.unwrap(), PeerOfferState::Answered("a1".into()));
                }
            }
            "submit_answer_as" => {
                let candidates = store.finish_peer_offer(id, "a1").await.unwrap();
                assert_eq!(candidates.len(), usize::from(expected["ice_seen"] == true));
                assert!(store.finish_peer_offer(id, "changed").await.is_err());
            }
            "trickle_as" => {
                let candidate = store
                    .queue_peer_candidate(id, &json!({"candidate":"ice"}))
                    .await
                    .unwrap();
                assert_eq!(
                    matches!(candidate, PeerCandidateState::Queued),
                    expected["answer"] == ""
                );
            }
            "revoke_as" | "setup_due_as" | "recovery_due_as" | "failed_immediate_as" => {
                let revoked = store.revoke_peer(id).await.unwrap();
                assert_eq!(revoked.len(), 1);
                hub.revoke(revoked, "retired").await.unwrap();
                if let Some(socket) = messages.as_mut() {
                    assert!(
                        matches!(socket.try_recv(), Ok(ControlMessage::PeerRevoked {peer_id,..}) if peer_id == id)
                    );
                }
            }
            "establish_as" | "relay_as" => {
                assert_eq!(store.peer_answer(id).await.unwrap().as_deref(), Some("a1"))
            }
            "claim_as" => {
                let (_, auth) = store.peer_owner(id, &machine.id).await.unwrap();
                assert_eq!(auth.transport, PeerTransport::Local);
            }
            // The daemon retains accepted work and owns the grace timer. These
            // transitions must preserve the original grant at the server.
            "accept_as" | "drop_inbox_as" | "disconnected_grace_as" => {}
            op => panic!("unknown grant action {op}"),
        }
        assert_eq!(state["signaling"], hub.online(&machine.id).await.unwrap());
        let active = store.valid_machine_peers(&machine.id).await.unwrap();
        for (name, id) in &ids {
            let expected = &state["grant"][name];
            let auth = active.iter().find(|auth| auth.peer_id == *id);
            assert_eq!(
                auth.is_some(),
                expected["phase"] != "absent" && expected["sealed"] != true
            );
            if let Some(auth) = auth {
                let actor = &actors[expected["actor"].as_str().unwrap()];
                assert_eq!(auth.actor.user_id, actor.user_id);
                assert_eq!(auth.actor.device_id, actor.device_id);
                assert_eq!(expected["transport"], json!(auth.transport));
                assert_eq!(auth.expires_at, timestamp(expires));
                // The stored authorization always carries the full deadline.
                // Check the actual lease too, so omitting activation fails.
                let until: i64 = store
                    .database()
                    .query_one(
                        Query::select()
                            .column(CpPeers::ExpiresAt)
                            .from(CpPeers::Table)
                            .and_where(Expr::col(CpPeers::Id).eq(id)),
                    )
                    .await
                    .unwrap()
                    .unwrap()
                    .try_get("", "expires_at")
                    .unwrap();
                if expected["activated"] == true {
                    assert_eq!(until, expires);
                } else {
                    assert!(until < expires && until <= now_ms() + 120_000);
                }
            }
        }
    }
    store.release_node(N1).await.unwrap();
}
