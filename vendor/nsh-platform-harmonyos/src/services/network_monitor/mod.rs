//! HarmonyOS default network monitor backed by `ohos-net-connection-binding`.

mod core;

use std::sync::{OnceLock, Weak, atomic::Ordering};

use nsh_core::platform::Network;
use ohos_net_connection_binding::{
    CallbackId, NetBearerType, NetCap, NetConnCallback, get_default_net, has_default_net,
    is_default_net_metered,
};

use self::core::{Bearer, MonitorCore, classify_network};
use crate::app::runtime::{Dispatcher, Message};

static MONITOR: OnceLock<MonitorCore<Dispatcher, CallbackId>> = OnceLock::new();

fn monitor() -> &'static MonitorCore<Dispatcher, CallbackId> {
    MONITOR.get_or_init(MonitorCore::default)
}

fn is_live(dispatcher: &Dispatcher) -> bool {
    dispatcher.live.load(Ordering::Acquire)
}

fn deliver(dispatcher: &Dispatcher, network: Network) {
    dispatcher.send(Message::HostNetwork(network));
}

fn map_bearer(bearer: NetBearerType) -> Bearer {
    match bearer {
        NetBearerType::Wifi => Bearer::Wifi,
        NetBearerType::Cellular => Bearer::Cellular,
        NetBearerType::Ethernet => Bearer::Ethernet,
        NetBearerType::Bluetooth | NetBearerType::Vpn | NetBearerType::Unknown(_) => Bearer::Other,
    }
}

pub(crate) fn current_network() -> Network {
    let Ok(has_default) = has_default_net() else {
        return Network::default();
    };
    if !has_default {
        return classify_network(false, None, None);
    }
    let bearers_and_cap = get_default_net()
        .and_then(|handle| handle.net_capabilities())
        .ok()
        .map(|caps| {
            let not_metered = caps.net_caps.contains(&NetCap::NotMetered);
            let bearers: Vec<Bearer> = caps.bearer_types.into_iter().map(map_bearer).collect();
            (bearers, not_metered)
        });
    let metered = is_default_net_metered().ok();
    match bearers_and_cap {
        Some((bearers, not_metered)) => {
            classify_network(true, Some((&bearers, not_metered)), metered)
        }
        None => classify_network(true, None, metered),
    }
}

fn notify() {
    let _ = std::panic::catch_unwind(|| {
        monitor().notify(is_live, current_network, deliver);
    });
}

unsafe extern "C" fn on_handle<H>(_: *mut H) {
    notify();
}

unsafe extern "C" fn on_caps<H, C>(_: *mut H, _: *mut C) {
    notify();
}

unsafe extern "C" fn on_unavailable() {
    notify();
}

pub(crate) fn subscribe(route: Weak<Dispatcher>, initial_network: Network) {
    let monitor = monitor();
    monitor.ensure_registered(|| {
        let callback = NetConnCallback {
            on_network_available: Some(on_handle),
            on_net_capabilities_change: Some(on_caps),
            on_net_lost: Some(on_handle),
            on_net_unavailable: Some(on_unavailable),
            ..Default::default()
        };
        callback
            .register_default_net_conn_callback()
            .map_err(|error| error.to_string())
    });
    monitor.subscribe(route, initial_network, is_live, current_network, deliver);
}
