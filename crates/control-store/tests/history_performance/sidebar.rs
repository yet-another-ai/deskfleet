use super::*;

#[tokio::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn historical_turns_and_resolved_requests_do_not_grow_sidebar_reads() {
    let mut f = Fixture::new().await;
    f.catalog(&["1", "2"]).await;
    let mut baseline = None;
    for (id, count) in [("1", 10), ("2", 1000)] {
        let mut state = snapshot(id, "1", "active");
        if count == 1000 {
            state["inputs"] = json!([{"state":"delivered","content":"x".repeat(5 * 1024 * 1024)}]);
        }
        state["session"]["lastReadSeq"] = json!("1");
        for i in 0..count {
            state["turns"].as_array_mut().unwrap().push(
                json!({"id":i.to_string(),"state":"completed","endedAt":"2026-12-25T12:00:00Z"}),
            );
            for key in ["permissions", "elicitations"] {
                state[key].as_array_mut().unwrap().push(json!({"id":i.to_string(),"state":"resolved","createdAt":"2026-12-25T11:00:00Z"}));
            }
        }
        state["turns"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"2000","state":"running"}));
        for key in ["permissions", "elicitations"] {
            for request in ["2001", "2002"] {
                state[key].as_array_mut().unwrap().push(
                    json!({"id":request,"state":"pending","createdAt":"2026-12-25T13:00:00Z"}),
                );
            }
        }
        f.store
            .sync_history(&f.machine, id, state, vec![], vec![])
            .await
            .unwrap();
        let meter = sql_meter::SqlMeter::default();
        f.store.set_query_metrics(meter.start());
        let listed = f
            .store
            .sidebar_sessions(&f.machine, Some(id), 0, 10, "active")
            .await
            .unwrap();
        meter
            .reads(f.store.database(), 1, 1, |row, index| {
                let value = row.try_get_by_index::<Value>(index).unwrap();
                serde_json::to_vec(&value).unwrap().len()
            })
            .await;
        assert_eq!(listed["sessions"].as_array().unwrap().len(), 1);
        let summary = &listed["sessions"][0];
        assert_eq!(summary["session"]["lastMessageAt"], "2026-12-25T12:00:00Z");
        assert_eq!(summary["session"]["lastReadSeq"], "1");
        assert_eq!(summary["turns"], json!([{"id":"2000","state":"running"}]));
        assert_eq!(summary["pendingPermissions"], 2);
        assert_eq!(summary["pendingElicitations"], 2);
        for key in ["permissions", "elicitations"] {
            assert_eq!(summary[key].as_array().unwrap().len(), 1);
        }
        let size = summary.to_string().len();
        assert_eq!(*baseline.get_or_insert(size), size);
        let notifications = f.store.session_summary(&f.machine, id).await.unwrap();
        assert_eq!(
            notifications["sessions"][0]["turns"]
                .as_array()
                .unwrap()
                .len(),
            count + 1
        );
        assert_eq!(
            notifications["sessions"][0]["permissions"]
                .as_array()
                .unwrap()
                .len(),
            count + 2
        );
    }
    f.close().await;
}
