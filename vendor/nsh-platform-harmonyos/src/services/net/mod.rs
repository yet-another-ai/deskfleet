//! Streaming HTTP transport behind `fetch` on HarmonyOS.
//! Pure transport mechanics and tests live in [`transport`].

mod transport;

use std::sync::Arc;

use nsh_engine::Network;

use self::transport::{NetRuntime, UreqNetwork};
#[allow(unused_imports)]
pub(crate) use self::transport::{SystemProxy, is_loopback_url};

impl SystemProxy {
    pub(crate) fn read() -> Result<Self, Box<dyn std::error::Error>> {
        let system = ohos_net_connection_binding::get_default_http_proxy()?;
        let proxy = if system.host.is_empty() {
            None
        } else {
            let mut builder = ureq::Proxy::builder(ureq::ProxyProtocol::Http)
                .host(&system.host)
                .port(system.port);
            for exclusion in &system.exclusion_list {
                builder = builder.no_proxy(exclusion);
            }
            Some(builder.build()?)
        };
        Ok(Self::from_proxy(proxy))
    }
}

struct OhosRuntime;

impl NetRuntime for OhosRuntime {
    fn read_proxy(&self) -> Result<SystemProxy, Box<dyn std::error::Error>> {
        SystemProxy::read()
    }

    fn spawn_fetch(&self, task: Box<dyn FnOnce() + Send + 'static>) -> Result<(), String> {
        crate::services::executor::Executor::fetch()?.submit(task)
    }

    fn spawn_stream(&self, task: Box<dyn FnOnce() + Send + 'static>) -> Result<(), String> {
        crate::services::executor::Executor::stream(task)
    }
}

/// Each engine owns its connection reuse and admission budget.
pub(crate) fn network() -> Arc<dyn Network> {
    Arc::new(UreqNetwork::with_runtime(Arc::new(OhosRuntime)))
}
