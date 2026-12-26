//! Process-lifetime executor for mobile bridges that have no ambient runtime.

use std::sync::LazyLock;
use tokio::runtime::{Builder, Runtime};

/// Viewer sessions, NAT checks and port forwarding share the same worker pool.
/// Owners close their own resources while the pool remains available to peers.
pub fn mobile_runtime() -> Result<&'static Runtime, String> {
    static RUNTIME: LazyLock<Result<Runtime, String>> = LazyLock::new(|| {
        Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("mobile-rtc")
            .enable_all()
            .build()
            .map_err(|error| format!("failed to start mobile runtime: {error}"))
    });
    RUNTIME.as_ref().map_err(Clone::clone)
}
