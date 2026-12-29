//! Linux AT-SPI2 and lock-screen text-input focus detection.

use std::collections::{HashMap, VecDeque};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use tokio::runtime::{Builder, Runtime};
use zbus::export::futures_core::Stream;
use zbus::{Connection, MessageStream, OwnedObjectPath, OwnedVariant, Proxy};

use crate::focus::{
    FocusProbe, FocusSample, LinuxAccessibleInfo, classify_linux_focus,
    linux_atspi::{STATE_ACTIVE, STATE_FOCUSED, state_has},
};

const DBUS_TIMEOUT: Duration = Duration::from_millis(50);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(200);
const RECONNECT_BACKOFF: Duration = Duration::from_secs(2);
const SCAN_INTERVAL: Duration = Duration::from_millis(500);
const MAX_SCAN_NODES: usize = 256;
const MAX_SCAN_DEPTH: usize = 8;

const SCREENSAVERS: [(&str, &str); 2] = [
    (
        "org.freedesktop.ScreenSaver",
        "/org/freedesktop/ScreenSaver",
    ),
    ("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver"),
];

pub(super) fn probe(runtime: &crate::background_poll::ObserverRuntime) -> FocusProbe<()> {
    FocusProbe::new(runtime, || {
        let mut monitor = LinuxFocusMonitor::new();
        let mut previous = 0;
        move |revision| {
            let force_scan = previous != revision;
            previous = revision;
            monitor.poll(force_scan)
        }
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct AccessibleRef {
    bus_name: String,
    path: String,
}

struct LinuxFocusMonitor {
    rt: Option<Runtime>,
    session_bus: Option<Connection>,
    a11y_bus: Option<Connection>,
    events: Option<MessageStream>,
    focused: Option<AccessibleRef>,
    /// Cached index into `SCREENSAVERS`, or `Some(None)` when neither service exists.
    screensaver: Option<Option<usize>>,
    last_connect_attempt: Option<Instant>,
    last_scan: Option<Instant>,
}

impl LinuxFocusMonitor {
    fn new() -> Self {
        let rt = Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()
            .ok();
        Self {
            rt,
            session_bus: None,
            a11y_bus: None,
            events: None,
            focused: None,
            screensaver: None,
            last_connect_attempt: None,
            last_scan: None,
        }
    }

    fn poll(&mut self, force_scan: bool) -> FocusSample<()> {
        let Some(rt) = self.rt.take() else {
            return FocusSample {
                focus: None,
                rect: None,
            };
        };
        let sample = rt.block_on(self.poll_async(force_scan));
        self.rt = Some(rt);
        sample
    }

    async fn poll_async(&mut self, force_scan: bool) -> FocusSample<()> {
        self.ensure_connections().await;
        if self.session_bus.is_none() && self.a11y_bus.is_none() {
            return FocusSample {
                focus: None,
                rect: None,
            };
        }

        self.drain_focus_events().await;
        if force_scan {
            self.focused = None;
        }

        let screen_locked = self.query_screen_locked().await;

        let mut element_info = None;
        if let Some(target) = self.focused.clone() {
            match self.query_accessible(&target).await {
                Some((info, true)) => element_info = Some(info),
                _ => self.focused = None,
            }
        }

        if element_info.is_none()
            && self.a11y_bus.is_some()
            && (force_scan || self.last_scan.is_none_or(|t| t.elapsed() >= SCAN_INTERVAL))
        {
            self.last_scan = Some(Instant::now());
            if let Some((target, info)) = self.scan_focused_accessible().await {
                self.focused = Some(target);
                element_info = Some(info);
            }
        }

        let focus = classify_linux_focus(element_info, screen_locked);
        tracing::trace!(?element_info, screen_locked, ?focus, "Linux focus sample");
        FocusSample {
            focus: Some(focus),
            rect: None,
        }
    }

    async fn ensure_connections(&mut self) {
        if self.session_bus.is_some() && self.a11y_bus.is_some() {
            return;
        }
        if self
            .last_connect_attempt
            .is_some_and(|last| last.elapsed() < RECONNECT_BACKOFF)
        {
            return;
        }
        self.last_connect_attempt = Some(Instant::now());

        if self.session_bus.is_none()
            && let Ok(Ok(conn)) = tokio::time::timeout(CONNECT_TIMEOUT, Connection::session()).await
        {
            self.session_bus = Some(conn);
        }

        if self.a11y_bus.is_none()
            && let Some(addr) = self.discover_a11y_address().await
            && let Ok(Ok(conn)) = tokio::time::timeout(
                CONNECT_TIMEOUT,
                zbus::connection::Builder::address(addr.as_str()).build(),
            )
            .await
        {
            if self.subscribe_atspi_events(&conn).await {
                self.events = Some(MessageStream::from(&conn));
            }
            self.a11y_bus = Some(conn);
        }
    }

    async fn discover_a11y_address(&self) -> Option<String> {
        if let Ok(addr) = std::env::var("AT_SPI_BUS_ADDRESS")
            && !addr.is_empty()
        {
            return Some(addr);
        }
        let session = self.session_bus.as_ref()?;
        let proxy = Proxy::new(session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus")
            .await
            .ok()?;
        let addr: String = tokio::time::timeout(DBUS_TIMEOUT, proxy.call("GetAddress", &()))
            .await
            .ok()?
            .ok()?;
        (!addr.is_empty()).then_some(addr)
    }

    async fn subscribe_atspi_events(&self, conn: &Connection) -> bool {
        if let Ok(registry) = Proxy::new(
            conn,
            "org.a11y.atspi.Registry",
            "/org/a11y/atspi/registry",
            "org.a11y.atspi.Registry",
        )
        .await
        {
            for event in ["object:state-changed:focused", "focus:"] {
                let _ = tokio::time::timeout(
                    DBUS_TIMEOUT,
                    registry.call::<_, _, ()>("RegisterEvent", &(event,)),
                )
                .await;
            }
        }
        let Ok(dbus) = Proxy::new(
            conn,
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
        )
        .await
        else {
            return false;
        };
        let mut ok = false;
        for rule in [
            "type='signal',interface='org.a11y.atspi.Event.Object',member='StateChanged'",
            "type='signal',interface='org.a11y.atspi.Event.Focus',member='Focus'",
        ] {
            if matches!(
                tokio::time::timeout(DBUS_TIMEOUT, dbus.call::<_, _, ()>("AddMatch", &(rule,)))
                    .await,
                Ok(Ok(()))
            ) {
                ok = true;
            }
        }
        ok
    }

    async fn drain_focus_events(&mut self) {
        let Some(stream) = &mut self.events else {
            return;
        };
        for _ in 0..64 {
            let next = std::future::poll_fn(|cx: &mut Context<'_>| {
                match Pin::new(&mut *stream).poll_next(cx) {
                    Poll::Ready(item) => Poll::Ready(Some(item)),
                    Poll::Pending => Poll::Ready(None),
                }
            })
            .await;
            match next {
                Some(Some(Ok(msg))) => {
                    let header = msg.header();
                    let (Some(interface), Some(member), Some(sender), Some(path)) = (
                        header.interface(),
                        header.member(),
                        header.sender(),
                        header.path(),
                    ) else {
                        continue;
                    };
                    let target = AccessibleRef {
                        bus_name: sender.to_string(),
                        path: path.to_string(),
                    };
                    if interface.as_str() == "org.a11y.atspi.Event.Object"
                        && member.as_str() == "StateChanged"
                    {
                        if let Some((detail, detail1)) = parse_state_changed_body(&msg.body())
                            && detail == "focused"
                        {
                            if detail1 != 0 {
                                self.focused = Some(target);
                            } else if self.focused.as_ref() == Some(&target) {
                                self.focused = None;
                            }
                        }
                    } else if interface.as_str() == "org.a11y.atspi.Event.Focus"
                        && member.as_str() == "Focus"
                    {
                        self.focused = Some(target);
                    }
                }
                Some(Some(Err(_))) | Some(None) => {
                    self.a11y_bus = None;
                    self.events = None;
                    self.focused = None;
                    break;
                }
                None => break,
            }
        }
    }

    async fn query_accessible(
        &self,
        target: &AccessibleRef,
    ) -> Option<(LinuxAccessibleInfo, bool)> {
        let conn = self.a11y_bus.as_ref()?;
        let accessible = accessible_proxy(conn, &target.bus_name, &target.path).await?;
        let role: u32 = tokio::time::timeout(DBUS_TIMEOUT, accessible.call("GetRole", &()))
            .await
            .ok()?
            .ok()?;
        let states: Vec<u32> = tokio::time::timeout(DBUS_TIMEOUT, accessible.call("GetState", &()))
            .await
            .ok()?
            .ok()?;
        Some((
            LinuxAccessibleInfo::from_atspi(role, &states),
            state_has(&states, STATE_FOCUSED),
        ))
    }

    async fn scan_focused_accessible(&self) -> Option<(AccessibleRef, LinuxAccessibleInfo)> {
        let conn = self.a11y_bus.as_ref()?;
        let deadline = Instant::now() + DBUS_TIMEOUT;
        let root = accessible_proxy(
            conn,
            "org.a11y.atspi.Registry",
            "/org/a11y/atspi/accessible/root",
        )
        .await?;
        let apps: Vec<(String, OwnedObjectPath)> =
            tokio::time::timeout_at(deadline.into(), root.call("GetChildren", &()))
                .await
                .ok()?
                .ok()?;

        let mut queue: VecDeque<(AccessibleRef, usize)> = VecDeque::new();
        for (bus_name, path) in apps {
            if Instant::now() >= deadline {
                break;
            }
            let Some(app_proxy) = accessible_proxy(conn, &bus_name, path.as_str()).await else {
                continue;
            };
            let Ok(Ok(windows)) = tokio::time::timeout_at(
                deadline.into(),
                app_proxy.call::<_, _, Vec<(String, OwnedObjectPath)>>("GetChildren", &()),
            )
            .await
            else {
                continue;
            };
            for (win_bus, win_path) in windows {
                if Instant::now() >= deadline {
                    break;
                }
                let Some(win_proxy) = accessible_proxy(conn, &win_bus, win_path.as_str()).await
                else {
                    continue;
                };
                if let Ok(Ok(states)) = tokio::time::timeout_at(
                    deadline.into(),
                    win_proxy.call::<_, _, Vec<u32>>("GetState", &()),
                )
                .await
                    && (state_has(&states, STATE_ACTIVE) || state_has(&states, STATE_FOCUSED))
                {
                    queue.push_back((
                        AccessibleRef {
                            bus_name: win_bus,
                            path: win_path.to_string(),
                        },
                        0,
                    ));
                }
            }
        }

        let mut visited = 0usize;
        while let Some((node, depth)) = queue.pop_front() {
            if visited >= MAX_SCAN_NODES || Instant::now() >= deadline {
                break;
            }
            visited += 1;
            let Some(proxy) = accessible_proxy(conn, &node.bus_name, &node.path).await else {
                continue;
            };
            let Ok(Ok(states)) = tokio::time::timeout_at(
                deadline.into(),
                proxy.call::<_, _, Vec<u32>>("GetState", &()),
            )
            .await
            else {
                continue;
            };
            if state_has(&states, STATE_FOCUSED)
                && let Ok(Ok(role)) = tokio::time::timeout_at(
                    deadline.into(),
                    proxy.call::<_, _, u32>("GetRole", &()),
                )
                .await
            {
                return Some((node, LinuxAccessibleInfo::from_atspi(role, &states)));
            }
            if depth >= MAX_SCAN_DEPTH {
                continue;
            }
            if let Ok(Ok(children)) = tokio::time::timeout_at(
                deadline.into(),
                proxy.call::<_, _, Vec<(String, OwnedObjectPath)>>("GetChildren", &()),
            )
            .await
            {
                for (child_bus, child_path) in children {
                    queue.push_back((
                        AccessibleRef {
                            bus_name: child_bus,
                            path: child_path.to_string(),
                        },
                        depth + 1,
                    ));
                }
            }
        }
        None
    }

    async fn query_screen_locked(&mut self) -> bool {
        let Some(session) = self.session_bus.as_ref() else {
            return false;
        };
        match self.screensaver {
            Some(Some(index)) => {
                let (dest, path) = SCREENSAVERS[index];
                if let Some(active) = query_screensaver_active(session, dest, path).await {
                    return active;
                }
                self.screensaver = None;
                false
            }
            Some(None) => false,
            None => {
                for (index, &(dest, path)) in SCREENSAVERS.iter().enumerate() {
                    if let Some(active) = query_screensaver_active(session, dest, path).await {
                        self.screensaver = Some(Some(index));
                        return active;
                    }
                }
                self.screensaver = Some(None);
                false
            }
        }
    }
}

async fn accessible_proxy<'a>(
    conn: &'a Connection,
    bus: &'a str,
    path: &'a str,
) -> Option<Proxy<'a>> {
    Proxy::new(conn, bus, path, "org.a11y.atspi.Accessible")
        .await
        .ok()
}

async fn query_screensaver_active(conn: &Connection, dest: &str, path: &str) -> Option<bool> {
    let proxy = Proxy::new(conn, dest, path, dest).await.ok()?;
    tokio::time::timeout(DBUS_TIMEOUT, proxy.call("GetActive", &()))
        .await
        .ok()?
        .ok()
}

fn parse_state_changed_body(body: &zbus::message::Body) -> Option<(String, i32)> {
    if let Ok((detail, detail1, _, _, _)) = body.deserialize::<(
        String,
        i32,
        i32,
        OwnedVariant,
        HashMap<String, OwnedVariant>,
    )>() {
        return Some((detail, detail1));
    }
    if let Ok((detail, detail1, _, _, _)) =
        body.deserialize::<(String, i32, i32, OwnedVariant, (String, OwnedObjectPath))>()
    {
        return Some((detail, detail1));
    }
    None
}
