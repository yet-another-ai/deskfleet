//! Best-effort mobile delivery must not hold up a committed history upload.
use futures_util::future::BoxFuture;
use std::{future::Future, time::Duration};
use tokio::{
    sync::mpsc,
    task::{JoinHandle, JoinSet},
    time::timeout,
};

// A single upload can enqueue 16 sessions. Buffer two full uploads and bound
// provider and database work independently of the number of HTTP workers.
const QUEUED_BATCHES: usize = 32;
const ACTIVE_BATCHES: usize = 4;
const DELIVERY_DEADLINE: Duration = Duration::from_secs(30);

type Batch = BoxFuture<'static, ()>;

pub(crate) struct Queue {
    pending: mpsc::Sender<Batch>,
    worker: JoinHandle<()>,
}

impl Queue {
    pub(crate) fn start() -> Self {
        let (pending, receiver) = mpsc::channel(QUEUED_BATCHES);
        Self {
            pending,
            worker: tokio::spawn(dispatch(receiver, DELIVERY_DEADLINE)),
        }
    }

    pub(crate) fn submit(&self, batch: impl Future<Output = ()> + Send + 'static) {
        // Delivery errors cannot undo the history commit. Never retain another
        // request or spawn an extra worker when the provider is overloaded.
        if let Err(error) = self.pending.try_send(Box::pin(batch)) {
            tracing::warn!(%error, "skipping mobile push batch");
        }
    }
}

impl Drop for Queue {
    fn drop(&mut self) {
        // Dropping the dispatcher also drops its JoinSet and queued futures.
        self.worker.abort();
    }
}

async fn dispatch(mut receiver: mpsc::Receiver<Batch>, deadline: Duration) {
    let mut active = JoinSet::new();
    loop {
        tokio::select! {
            batch = receiver.recv(), if active.len() < ACTIVE_BATCHES => {
                let Some(batch) = batch else { break };
                active.spawn(async move {
                    if timeout(deadline, batch).await.is_err() {
                        tracing::warn!("mobile push batch timed out");
                    }
                });
            }
            Some(result) = active.join_next(), if !active.is_empty() => {
                if let Err(error) = result {
                    tracing::error!(%error, "mobile push batch failed");
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn overload_stays_bounded_and_shutdown_drops_pending_and_started_batches() {
        let queue = Queue::start();
        let (started, mut observe) = mpsc::channel(ACTIVE_BATCHES);
        for _ in 0..ACTIVE_BATCHES {
            let started = started.clone();
            queue.submit(async move {
                started.send(()).await.unwrap();
                std::future::pending::<()>().await;
            });
        }
        drop(started);
        for _ in 0..ACTIVE_BATCHES {
            observe.recv().await.unwrap();
        }
        let mut pending = Vec::new();
        for _ in 0..=QUEUED_BATCHES {
            let (send, receive) = oneshot::channel();
            pending.push(receive);
            queue.submit(async move { send.send(()).unwrap() });
        }
        // The extra batch was rejected without dispatching it.
        assert!(pending.pop().unwrap().await.is_err());
        assert_eq!(queue.pending.capacity(), 0);
        drop(queue);
        assert_eq!(observe.recv().await, None);
        for receive in pending {
            assert!(receive.await.is_err());
        }
    }

    #[tokio::test]
    async fn stalled_delivery_releases_capacity_for_later_batches() {
        let (send, receive) = mpsc::channel(QUEUED_BATCHES);
        let worker = tokio::spawn(dispatch(receive, Duration::from_millis(20)));
        for _ in 0..ACTIVE_BATCHES {
            send.send(Box::pin(std::future::pending())).await.unwrap();
        }
        let (done, delivered) = oneshot::channel();
        send.send(Box::pin(async move { done.send(()).unwrap() }))
            .await
            .unwrap();
        timeout(Duration::from_secs(3), delivered)
            .await
            .unwrap()
            .unwrap();
        drop(send);
        worker.await.unwrap();
    }
}
