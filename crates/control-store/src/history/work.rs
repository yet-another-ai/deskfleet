//! CPU-only history transforms. Transactions and sequence decisions stay ordered.
use super::{command_storage, event_storage, viewer};
use crate::{Error, Result};
use rayon::prelude::*;
use serde_json::Value;
use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use tokio::sync::{Semaphore, oneshot};

// Small incremental updates avoid a round-trip to the pool. Limit whole
// batches too, since a single request can contain up to 64 MiB of JSON.
const LARGE_BATCH: usize = 128 * 1024;
static BATCHES: Semaphore = Semaphore::const_new(4);

async fn run<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    let permit = BATCHES.acquire().await.map_err(|_| Error::HistoryWorker)?;
    let (send, receive) = oneshot::channel();
    rayon::spawn(move || {
        // Cancellation cannot release a running job's budget. A panic must
        // fail this transaction rather than reach Rayon's process abort hook.
        let _permit = permit;
        if !send.is_closed() {
            let outcome = catch_unwind(AssertUnwindSafe(work)).unwrap_or(Err(Error::HistoryWorker));
            let _ = send.send(outcome);
        }
    });
    receive.await.map_err(|_| Error::HistoryWorker)?
}

/// Estimate work from string lengths and JSON nodes, stopping at the
/// threshold without serializing the input or walking an entire large tree.
fn large(events: &[Value]) -> bool {
    fn visit(value: &Value, budget: &mut usize) -> bool {
        *budget = budget.saturating_sub(size_of::<Value>());
        *budget == 0
            || match value {
                Value::String(text) => {
                    *budget = budget.saturating_sub(text.len());
                    *budget == 0
                }
                Value::Array(items) => items.iter().any(|item| visit(item, budget)),
                Value::Object(fields) => fields.iter().any(|(key, item)| {
                    *budget = budget.saturating_sub(key.len());
                    visit(item, budget)
                }),
                _ => false,
            }
    }
    let mut budget = LARGE_BATCH;
    events.iter().any(|event| visit(event, &mut budget))
}

fn decode((seq, record): (i64, String)) -> Result<(i64, Value)> {
    let mut event = serde_json::from_str(&record)?;
    command_storage::compact_event(&mut event);
    Ok((seq, event))
}

pub(super) async fn prepare(
    previous: Vec<(i64, String)>,
    sequences: Vec<i64>,
    events: Vec<Value>,
    mut watermark: i64,
    authenticated: bool,
) -> Result<(i64, Vec<Value>)> {
    let parallel =
        previous.iter().map(|(_, text)| text.len()).sum::<usize>() >= LARGE_BATCH || large(&events);
    let prepare = move || {
        let mut previous: BTreeMap<_, _> = if parallel {
            previous
                .into_par_iter()
                .map(decode)
                .collect::<Result<_>>()?
        } else {
            previous.into_iter().map(decode).collect::<Result<_>>()?
        };
        // Retries can duplicate an earlier sequence in this same upload.
        // Keep gap checks and conflict precedence in the original wire order.
        let mut insertions = Vec::new();
        for (seq, mut event) in sequences.into_iter().zip(events) {
            command_storage::compact_event(&mut event);
            if let Some(existing) = previous.get(&seq) {
                if *existing != event {
                    return Err(Error::Conflict(
                        "event sequence already has different content",
                    ));
                }
                continue;
            }
            if seq != watermark + 1 {
                if authenticated && insertions.is_empty() && seq > watermark + 1 {
                    return Err(Error::HistoryBaseMissing);
                }
                return Err(Error::Conflict("history event gap"));
            }
            previous.insert(seq, event.clone());
            insertions.push(event);
            watermark = seq;
        }
        Ok((watermark, insertions))
    };
    if parallel {
        run(prepare).await
    } else {
        prepare()
    }
}

pub(super) async fn encode(events: Vec<Value>) -> Result<Vec<Value>> {
    if !large(&events) {
        return Ok(events.into_iter().map(event_storage::encode).collect());
    }
    run(move || Ok(events.into_par_iter().map(event_storage::encode).collect())).await
}

pub(super) async fn page(records: String, index: Option<u32>) -> Result<Value> {
    let parallel = records.len() >= LARGE_BATCH;
    let project = move || {
        let mut events: Vec<Value> = serde_json::from_str(&records)?;
        let normalize = |event: &mut Value| -> Result<()> {
            command_storage::compact_event(event);
            if let Some(index) = index {
                viewer::project(event, index)?;
            }
            Ok(())
        };
        if parallel {
            events.par_iter_mut().try_for_each(normalize)?;
        } else {
            events.iter_mut().try_for_each(normalize)?;
        }
        Ok(Value::Array(events))
    };
    if parallel {
        run(project).await
    } else {
        project()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn replay_and_encoding_keep_order_and_nul_originals_on_both_paths() {
        for size in [24, LARGE_BATCH] {
            let first = json!({"seq":"1","payload":"previous"});
            let second = json!({"seq":"2","payload":["x".repeat(size), "a\u{0}b"]});
            let third = json!({"seq":"3","payload":"last"});
            let events = vec![first.clone(), second.clone(), second.clone(), third.clone()];
            assert_eq!(large(&events), size == LARGE_BATCH);
            let (watermark, fresh) = prepare(
                vec![(1, first.to_string())],
                vec![1, 2, 2, 3],
                events,
                1,
                true,
            )
            .await
            .unwrap();
            assert_eq!(watermark, 3);
            assert_eq!(fresh, [second.clone(), third.clone()]);
            let encoded = encode(fresh).await.unwrap();
            assert_eq!(encoded[0]["original"], second.to_string());
            assert_eq!(encoded[0]["record"]["payload"][1], "a�b");
            assert_eq!(encoded[1]["record"], third);
        }
    }

    #[tokio::test]
    async fn conflicts_and_missing_initial_sequences_survive_offloading() {
        let event = json!({"payload":"x".repeat(LARGE_BATCH)});
        let missing = prepare(vec![], vec![2], vec![event.clone()], 0, true).await;
        assert!(matches!(missing, Err(Error::HistoryBaseMissing)));
        let conflict = prepare(vec![], vec![1, 1], vec![event, json!({})], 0, true).await;
        assert!(matches!(conflict, Err(Error::Conflict(_))));
    }

    #[tokio::test]
    async fn large_page_preserves_order_and_reports_invalid_parts() {
        let event = json!({
            "kind":"input","seq":"1",
            "payload":{"content":[{"type":"text","text":"x".repeat(LARGE_BATCH)}]},
        });
        let records = json!([event, {"seq":"2"}]).to_string();
        let events = page(records.clone(), Some(0)).await.unwrap();
        assert_eq!(events[0]["seq"], "1");
        assert_eq!(events[0]["historyPart"], json!({"index":0,"count":4}));
        assert_eq!(events[1], json!({"seq":"2"}));
        assert!(matches!(
            page(records, Some(4)).await,
            Err(Error::Invalid(_))
        ));
    }

    #[tokio::test]
    async fn a_failed_transform_does_not_abort_other_history_work() {
        let failed: Result<()> = run(|| panic!("test worker failure")).await;
        assert!(matches!(failed, Err(Error::HistoryWorker)));
        assert!(
            run(|| Ok(rayon::current_thread_index().is_some()))
                .await
                .unwrap()
        );
    }
}
