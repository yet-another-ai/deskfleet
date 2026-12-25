use super::{Fixture, Value, json, snapshot};

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn jsonb_replay_matches_daemon_body_pages() {
    let f = Fixture::new().await;
    let long = format!("{}🌱{}", "x".repeat(32767), "y".repeat(32768));
    let cases: Vec<Value> = serde_json::from_str(
        &include_str!("../../../../proto/fixtures/agent-history-pages.json")
            .replace("@long@", &long)
            .replace("@prefix@", &"t".repeat(1023))
            .replace("@wide@", &"🌱".repeat(512)),
    )
    .unwrap();
    let events = cases
        .iter()
        .enumerate()
        .map(|(i, case)| {
            json!({
                "kind":case["kind"],"payload":case["payload"],"seq":(i+1).to_string(),
                "sessionId":"1","createdAt":"2026-12-25T00:00:00Z"
            })
        })
        .collect();
    f.store
        .sync_history(
            &f.machine,
            "1",
            snapshot("1", &cases.len().to_string(), "active"),
            events,
            vec![],
        )
        .await
        .unwrap();
    for (i, case) in cases.iter().enumerate() {
        let name = &case["name"];
        let body = case["body"].as_str().unwrap();
        let units = body.encode_utf16().collect::<Vec<_>>();
        let count = units.len().div_ceil(32768);
        let mut offset = 0;
        for index in 0..count {
            let result = f
                .store
                .viewer_events(&f.machine, "1", i as i64, 1, index as u32, false)
                .await
                .unwrap();
            let row = &result["events"][0];
            let mut part = json!({"index":index,"count":count});
            if case["kind"] == "permission" {
                part["requiresSnapshot"] = true.into();
                assert_eq!(row["kind"], "acp");
                assert_eq!(row["payload"]["sessionId"], "provider");
                assert_eq!(row["payload"]["_meta"]["deskfleet"]["subagent"], true);
            }
            assert_eq!(row["historyPart"], part, "{name}");
            assert_eq!(row["payload"]["update"]["title"], case["title"], "{name}");
            let page = [
                "/payload/content/0/text",
                "/payload/update/content/text",
                "/payload/update/content/0/content/text",
            ]
            .into_iter()
            .find_map(|path| row.pointer(path)?.as_str())
            .unwrap();
            let mut end = ((index + 1) * 32768).min(units.len());
            if (0xd800..=0xdbff).contains(&units[end - 1]) {
                end -= 1;
            }
            assert!(
                page.encode_utf16().eq(units[offset..end].iter().copied()),
                "{name}, page {index}"
            );
            offset = end;
        }
    }
    f.close().await;
}
