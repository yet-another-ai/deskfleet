use super::{Error, Fixture, event, json, snapshot};

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn viewer_snapshot_keeps_actionable_inputs_and_omits_old_and_oversized_content() {
    let fixture = Fixture::new().await;
    let (store, machine) = (&fixture.store, &fixture.machine);
    let mut original = snapshot("1", "3", "active");
    original["runs"] = json!([{"generation":1}, {"generation":2}]);
    original["turns"] = json!([{"id":"t","state":"completed"}]);
    original["permissions"] = json!([{"id":"p","state":"pending","request":{"toolCall":"review"}}]);
    original["elicitations"] =
        json!([{"id":"q","state":"pending","request":{"message":"What next?"}}]);
    original["inputs"] = json!([
        {"id":"1","state":"delivered","content":[{"type":"image","data":"x".repeat(1024*1024)},
            {"type":"resource","resource":{"text":"🔍".repeat(200)}}]},
        {"id":"2","state":"delivered","content":[{"type":"text","text":"Short prompt"}]},
        {"id":"3","state":"pending","content":[{"type":"image","data":"keep"}]},
        {"id":"4","state":"delivered","content":[{"type":"image","data":"latest non-withdrawn"}]},
        {"id":"5","state":"withdrawn","content":[{"type":"text","text":"recent".repeat(300)}]},
        {"id":"6","state":"withdrawn","content":[{"type":"text","text":"x".repeat(1024*1024)}]},
        {"id":"7","state":"withdrawn","content":[{"type":"image","data":"z".repeat(1024*1024)}]},
        {"id":"8","state":"withdrawn","content":[{"type":"text","text":"last"}]}
    ]);
    store
        .sync_history(machine, "1", original.clone(), vec![event("1")], vec![])
        .await
        .unwrap();
    let viewer = store.viewer_snapshot(machine, "1").await.unwrap();
    assert!(viewer.to_string().len() < 8 * 1024);
    let direct = store.session_snapshot(machine, "1").await.unwrap();
    assert_eq!(direct["snapshot"], original);
    assert_eq!(viewer["lastEventSeq"], "1");
    assert_eq!(viewer["lastObservedAt"], direct["lastObservedAt"]);
    original["compact"] = json!(true);
    original["runs"] = json!([{"generation":2}]);
    for (i, label) in [
        (0, "🔍".repeat(120)),
        (5, "x".repeat(120)),
        (6, String::new()),
    ] {
        original["inputs"][i]["contentPreview"] = json!(true);
        original["inputs"][i]["content"] = if label.is_empty() {
            json!([])
        } else {
            json!([{"type":"text","text":label}])
        };
    }
    assert_eq!(viewer["snapshot"], original);
    assert!(matches!(
        store.viewer_snapshot(machine, "2").await,
        Err(Error::NotFound)
    ));
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn metadata_patch_preserves_detail_and_participants_and_requires_a_committed_base() {
    let mut fixture = Fixture::new().await;
    let (store, machine) = (&mut fixture.store, &fixture.machine);

    let mut original = snapshot("1", "1", "active");
    original["inputs"] = json!([{"author":{"userId":"10"},"content":"x".repeat(5 * 1024 * 1024)}]);
    original["permissions"] = json!([{"actor":{"userId":"11"},"request":{"toolCall":"old"}}]);
    original["elicitations"] = json!([{"actor":{"userId":"12"}}]);
    store
        .sync_history(machine, "1", original.clone(), vec![event("1")], vec![])
        .await
        .unwrap();
    let mut session = original["session"].clone();
    session["title"] = json!("Changed");
    session["lastEventSeq"] = json!("2");
    let turn = json!({"id":"9","state":"completed"});
    let upload = |base: &str| {
        serde_json::from_value(json!({
            "sessionId":"1",
            "baseSeq":base,
            "snapshot":{"session":session,"runs":[],"turns":[turn]},
            "events":[{"seq":"2","sessionId":"1","kind":"turn","payload":turn}]
        }))
        .unwrap()
    };
    assert!(matches!(
        store.sync_machine_history(&fixture.auth, upload("2")).await,
        Err(Error::HistoryBaseMissing)
    ));
    // A lost connection can leave the full snapshot ahead of the contiguous
    // event cursor. Only the missing events are required on the next attempt.
    original["session"]["lastEventSeq"] = json!("2");
    assert_eq!(
        store
            .sync_history(machine, "1", original.clone(), vec![], vec![])
            .await
            .unwrap(),
        "1"
    );
    let meter = super::sql_meter::SqlMeter::default();
    store.set_query_metrics(meter.start());
    let (seq, notifications, invalidate) = store
        .sync_machine_history(&fixture.auth, upload("2"))
        .await
        .unwrap();
    meter.finish(16);
    assert_eq!(seq, "2");
    assert!(invalidate);
    assert_eq!(notifications.len(), 1);
    assert_eq!(notifications[0].title, "Changed");
    assert_eq!(notifications[0].user_ids, ["10", "11", "12"]);
    assert!(
        store
            .sync_machine_history(&fixture.auth, upload("1"))
            .await
            .unwrap()
            .1
            .is_empty()
    );
    let stored = store.session_snapshot(machine, "1").await.unwrap();
    original["session"] = session;
    original["turns"] = json!([turn]);
    assert_eq!(stored["snapshot"], original);
    fixture.close().await;
}
