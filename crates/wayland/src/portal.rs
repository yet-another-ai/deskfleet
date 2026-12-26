//! The portal adapter retains ScreenCast v6 fields that older wrappers discard.
use std::{
    collections::HashMap,
    os::fd::OwnedFd,
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use futures_util::StreamExt;
use zbus::{Connection, OwnedObjectPath, OwnedVariant, Proxy, Variant, proxy::SignalStream};

use crate::{
    APP_ID, AuthorizationMode, Error, PermissionSnapshot, PermissionStatus, Result, Source,
    input::{Eis, RemoteInput},
    token,
    virtual_input::VirtualInput,
    wlr_screencopy,
};

const DESTINATION: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const REMOTE: &str = "org.freedesktop.portal.RemoteDesktop";
const SCREEN: &str = "org.freedesktop.portal.ScreenCast";
type Properties = HashMap<String, OwnedVariant>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PortalMode {
    RemoteDesktop,
    WlrNative,
    ScreenCastOnly,
}

pub struct Live {
    pub connection: Option<Connection>,
    pub session: Option<OwnedObjectPath>,
    pub closed: Option<SignalStream<'static>>,
    pub owner_changed: Option<SignalStream<'static>>,
    pub sources: Vec<Source>,
    pub snapshot: PermissionSnapshot,
    pub portal_mode: PortalMode,
    pub input: Option<RemoteInput>,
    pub clipboard: crate::clipboard::SessionClipboard,
}

impl Live {
    pub async fn open_pipewire(
        connection: Connection,
        session: OwnedObjectPath,
        source: Source,
    ) -> Result<(OwnedFd, Source)> {
        let proxy = desktop_proxy(&connection, SCREEN).await?;
        let fd: zbus::OwnedFd = proxy
            .call(
                "OpenPipeWireRemote",
                &(&session, HashMap::<&str, Variant<'_>>::new()),
            )
            .await?;
        Ok((fd.into(), source))
    }

    pub async fn close(mut self) {
        drop(self.clipboard);
        if let Some(input) = self.input.as_mut() {
            let _ = input.detach();
        }
        // Closing our private bus connection also cancels any pending portal request.
        if let Some(connection) = self.connection {
            if let Some(session) = self.session
                && let Ok(proxy) = Proxy::new_owned(
                    connection.clone(),
                    DESTINATION,
                    session,
                    "org.freedesktop.portal.Session",
                )
                .await
            {
                let _ = tokio::time::timeout(
                    Duration::from_secs(1),
                    proxy.call::<_, _, ()>("Close", &()),
                )
                .await;
            }
            let _ = connection.close().await;
        }
    }
}

async fn desktop_proxy(connection: &Connection, interface: &'static str) -> Result<Proxy<'static>> {
    Ok(Proxy::new_owned(connection.clone(), DESTINATION, PATH, interface).await?)
}

pub async fn supported() -> Result<bool> {
    if !is_wayland_session() {
        return Ok(false);
    }
    if tokio::task::spawn_blocking(wlr_screencopy::available)
        .await
        .unwrap_or(false)
    {
        return Ok(true);
    }
    let check = async {
        let connection = Connection::session().await?;
        let result = probe_mode(&connection).await;
        let _ = connection.close().await;
        result
    };
    match tokio::time::timeout(Duration::from_millis(800), check).await {
        Ok(Ok(_)) => Ok(true),
        Ok(Err(_)) | Err(_) => Ok(false),
    }
}

fn select_portal_mode(
    remote: Option<(u32, u32)>,
    screen_sources: u32,
    screen_cursors: u32,
) -> Result<PortalMode> {
    if screen_sources & 1 == 0 || screen_cursors & 2 == 0 {
        return Err(Error::Unavailable(
            "ScreenCast monitor capture with an embedded cursor is required".into(),
        ));
    }
    // Compositors such as niri implement ScreenCast only while still exposing static
    // RemoteDesktop v2 (AvailableDeviceTypes=0); fall back to standalone ScreenCast.
    let has_remote_desktop =
        remote.is_some_and(|(version, devices)| version >= 2 && devices & 3 == 3);
    Ok(if has_remote_desktop {
        PortalMode::RemoteDesktop
    } else {
        PortalMode::ScreenCastOnly
    })
}

async fn probe_mode(connection: &Connection) -> Result<(PortalMode, u32)> {
    let screen = desktop_proxy(connection, SCREEN).await?;
    let screen_version: u32 = screen.get_property("version").await?;
    let sources: u32 = screen.get_property("AvailableSourceTypes").await?;
    let cursors: u32 = screen.get_property("AvailableCursorModes").await?;
    let remote = async {
        let remote = desktop_proxy(connection, REMOTE).await?;
        let version: u32 = remote.get_property("version").await?;
        let devices: u32 = remote.get_property("AvailableDeviceTypes").await?;
        Result::Ok((version, devices))
    }
    .await
    .ok();
    let mode = select_portal_mode(remote, sources, cursors)?;
    Ok((mode, screen_version))
}

async fn remote_desktop_available(connection: &Connection) -> bool {
    async {
        let remote = desktop_proxy(connection, REMOTE).await?;
        let version: u32 = remote.get_property("version").await?;
        let devices: u32 = remote.get_property("AvailableDeviceTypes").await?;
        Result::Ok(version >= 2 && devices & 3 == 3)
    }
    .await
    .unwrap_or(false)
}

async fn authorize_wlr(next_id: &mut u32) -> Result<Live> {
    let start_id = *next_id;
    let (sources, updated_next_id) = tokio::task::spawn_blocking(move || {
        let mut next = start_id;
        let sources = wlr_screencopy::list_sources(&mut next)?;
        Result::Ok((sources, next))
    })
    .await
    .map_err(|error| Error::Unavailable(error.to_string()))??;
    *next_id = updated_next_id;
    let input = if sources.is_empty() {
        None
    } else {
        connect_virtual_input().await
    };
    let control = input
        .as_ref()
        .is_some_and(|input| sources.iter().any(|source| input.controls(source)));
    let snapshot = granted_snapshot(!sources.is_empty(), control, true);
    Ok(Live {
        connection: None,
        session: None,
        closed: None,
        owner_changed: None,
        sources,
        snapshot,
        portal_mode: PortalMode::WlrNative,
        input,
        clipboard: crate::clipboard::SessionClipboard::inactive(),
    })
}

// A cancelled consent dialog may leave an atomic file update in flight.
// Keep subsequent restores ordered even when the original caller is gone.
pub(crate) async fn state_io<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    static FILE_ACCESS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let permit = FILE_ACCESS.acquire().await.map_err(|_| Error::Stopped)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        work()
    })
    .await
    .map_err(|_| Error::Stopped)?
}

pub async fn authorize(
    directory: &Path,
    mode: AuthorizationMode,
    connection_slot: &mut Option<Connection>,
    next_id: &mut u32,
) -> Result<Live> {
    if !is_wayland_session() {
        return Err(Error::Unavailable(
            "a logged-in Wayland session is required".into(),
        ));
    }
    // Enumerate all outputs without prompting when RemoteDesktop/EIS is unavailable and wlr-screencopy is supported.
    let has_remote_desktop = match tokio::time::timeout(Duration::from_millis(800), async {
        let connection = Connection::session().await?;
        let available = remote_desktop_available(&connection).await;
        let _ = connection.close().await;
        zbus::Result::Ok(available)
    })
    .await
    {
        Ok(Ok(available)) => available,
        Ok(Err(_)) | Err(_) => false,
    };
    if !has_remote_desktop
        && tokio::task::spawn_blocking(wlr_screencopy::available)
            .await
            .unwrap_or(false)
    {
        return authorize_wlr(next_id).await;
    }

    let state_dir = directory.to_owned();
    let restore = state_io(move || {
        let restore = token::prepare(&state_dir, mode)?;
        crate::identity::ensure_desktop_entry()?;
        Ok(restore)
    })
    .await?;
    let connection = Connection::session().await?;
    *connection_slot = Some(connection.clone());
    // Registration must be the first portal call on this connection. The desktop
    // file installed by the app uses this same basename on every launch.
    desktop_proxy(&connection, "org.freedesktop.host.portal.Registry")
        .await?
        .call::<_, _, ()>("Register", &(APP_ID, HashMap::<&str, Variant<'_>>::new()))
        .await?;
    let (portal_mode, screen_version) = probe_mode(&connection).await?;
    let bus = Proxy::new_owned(
        connection.clone(),
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
    )
    .await?;
    let owner_changed = bus
        .receive_signal_with_args("NameOwnerChanged", &[(0, DESTINATION)])
        .await?;
    let session_token = unique_token();
    let session_interface = match portal_mode {
        PortalMode::RemoteDesktop => REMOTE,
        PortalMode::ScreenCastOnly => SCREEN,
        PortalMode::WlrNative => unreachable!("WlrNative returns before portal setup"),
    };
    let mut created = request(
        &connection,
        session_interface,
        "CreateSession",
        None,
        HashMap::from([(
            "session_handle_token",
            Variant::from(session_token.as_str()),
        )]),
    )
    .await?;
    let session: OwnedObjectPath = String::try_from(
        created
            .remove("session_handle")
            .ok_or_else(|| malformed("missing session handle"))?,
    )?
    .try_into()?;
    let session_proxy = Proxy::new_owned(
        connection.clone(),
        DESTINATION,
        session.clone(),
        "org.freedesktop.portal.Session",
    )
    .await?;
    let closed = session_proxy.receive_signal("Closed").await?;
    let mut screen_options = HashMap::from([
        ("types", Variant::from(1u32)),
        ("multiple", Variant::from(true)),
        ("cursor_mode", Variant::from(2u32)),
    ]);
    if portal_mode == PortalMode::RemoteDesktop {
        let mut device_options = HashMap::from([
            ("types", Variant::from(3u32)),
            ("persist_mode", Variant::from(2u32)),
        ]);
        if let Some(restore) = restore.as_deref() {
            device_options.insert("restore_token", Variant::from(restore));
        }
        request(
            &connection,
            REMOTE,
            "SelectDevices",
            Some(&session),
            device_options,
        )
        .await?;
    } else if screen_version >= 4 {
        // Standalone ScreenCast sessions pass persist_mode/restore_token on SelectSources (v4+).
        screen_options.insert("persist_mode", Variant::from(2u32));
        if let Some(restore) = restore.as_deref() {
            screen_options.insert("restore_token", Variant::from(restore));
        }
    }
    request(
        &connection,
        SCREEN,
        "SelectSources",
        Some(&session),
        screen_options,
    )
    .await?;
    if portal_mode == PortalMode::RemoteDesktop {
        crate::clipboard::request_clipboard(&connection, &session).await;
    }
    // Persistence belongs to RemoteDesktop.SelectDevices for a combined session.
    let mut selected = request(
        &connection,
        session_interface,
        "Start",
        Some(&session),
        HashMap::new(),
    )
    .await?;
    let clipboard_enabled = portal_mode == PortalMode::RemoteDesktop
        && selected
            .remove("clipboard_enabled")
            .and_then(|value| bool::try_from(value).ok())
            .unwrap_or(false);
    let grants = selected
        .remove("devices")
        .map(u32::try_from)
        .transpose()?
        .unwrap_or_default();
    let returned_token = selected
        .remove("restore_token")
        .map(String::try_from)
        .transpose()?;
    let state_dir = directory.to_owned();
    let persistent = returned_token.is_some();
    state_io(move || token::write(&state_dir, returned_token.as_deref())).await?;
    let raw_streams = selected
        .remove("streams")
        .map(Vec::<(u32, Properties)>::try_from)
        .transpose()?
        .unwrap_or_default();
    let mut sources = parse_sources(raw_streams, next_id)?;
    crate::monitor_metadata::describe(&connection, directory, &mut sources).await;
    // Input setup must not discard streams the user already granted.
    let input = if sources.is_empty() {
        None
    } else if portal_mode == PortalMode::RemoteDesktop && grants & 3 == 3 {
        connect_input(&connection, &session).await
    } else if portal_mode == PortalMode::ScreenCastOnly {
        connect_virtual_input().await
    } else {
        None
    };
    let control = input
        .as_ref()
        .is_some_and(|input| sources.iter().any(|source| input.controls(source)));
    let snapshot = granted_snapshot(!sources.is_empty(), control, persistent);
    let clipboard =
        crate::clipboard::bind_session(&connection, &session, clipboard_enabled && control).await;
    Ok(Live {
        connection: Some(connection),
        session: Some(session),
        closed: Some(closed),
        owner_changed: Some(owner_changed),
        sources,
        snapshot,
        portal_mode,
        input,
        clipboard,
    })
}

pub(crate) async fn connect_input(
    connection: &Connection,
    session: &OwnedObjectPath,
) -> Option<RemoteInput> {
    let connected = async {
        let remote = desktop_proxy(connection, REMOTE).await?;
        let fd: zbus::OwnedFd = remote
            .call(
                "ConnectToEIS",
                &(session, HashMap::<&str, Variant<'_>>::new()),
            )
            .await?;
        Eis::connect(fd.into()).await
    }
    .await;
    match connected {
        Ok(input) => Some(RemoteInput::Eis(input)),
        Err(error) => {
            tracing::warn!(%error, "Wayland screen capture remains available without remote input");
            None
        }
    }
}

pub(crate) async fn connect_virtual_input() -> Option<RemoteInput> {
    let result = tokio::task::spawn_blocking(VirtualInput::prepare).await;
    match result {
        Ok(Ok(setup)) => match setup.finish() {
            Ok(input) => Some(RemoteInput::Virtual(input)),
            Err(error) => {
                tracing::warn!(%error, "Wayland virtual input keymap init failed; screen capture remains active");
                None
            }
        },
        Ok(Err(error)) => {
            tracing::warn!(%error, "Wayland virtual input unavailable; screen capture remains active");
            None
        }
        Err(error) => {
            tracing::warn!(%error, "Wayland virtual input setup panicked; screen capture remains active");
            None
        }
    }
}

fn granted_snapshot(screen_capture: bool, control: bool, persistent: bool) -> PermissionSnapshot {
    PermissionSnapshot {
        screen_capture,
        control: screen_capture && control,
        status: PermissionStatus::Granted,
        persistent,
    }
}

fn parse_sources(raw_streams: Vec<(u32, Properties)>, next_id: &mut u32) -> Result<Vec<Source>> {
    let mut sources = Vec::with_capacity(raw_streams.len());
    for (index, (node_id, mut properties)) in raw_streams.into_iter().enumerate() {
        let (width, height) = properties
            .remove("size")
            .map(<(i32, i32)>::try_from)
            .transpose()?
            .unwrap_or_default();
        let id = allocate_id(next_id)?;
        sources.push(Source {
            id,
            display_number: u32::try_from(index + 1)
                .map_err(|_| malformed("too many screen sources"))?,
            name: None,
            width: u32::try_from(width).unwrap_or_default(),
            height: u32::try_from(height).unwrap_or_default(),
            node_id,
            pipewire_serial: properties
                .remove("pipewire-serial")
                .map(u64::try_from)
                .transpose()?,
            mapping_id: properties
                .remove("mapping_id")
                .map(String::try_from)
                .transpose()?,
            position: properties
                .remove("position")
                .and_then(|value| <(i32, i32)>::try_from(value).ok()),
        });
    }
    Ok(sources)
}

fn is_wayland_session() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_some_and(|display| !display.is_empty())
        || std::env::var("XDG_SESSION_TYPE").as_deref() == Ok("wayland")
}

// Subscribe before making the call: a restored session can answer immediately.
async fn request(
    connection: &Connection,
    interface: &'static str,
    method: &str,
    session: Option<&OwnedObjectPath>,
    mut options: HashMap<&str, Variant<'_>>,
) -> Result<Properties> {
    let token = unique_token();
    options.insert("handle_token", Variant::from(token.clone()));
    let sender = connection
        .unique_name()
        .ok_or(Error::Stopped)?
        .as_str()
        .trim_start_matches(':')
        .replace('.', "_");
    let path = format!("{PATH}/request/{sender}/{token}");
    let request_proxy = Proxy::new_owned(
        connection.clone(),
        DESTINATION,
        path.clone(),
        "org.freedesktop.portal.Request",
    )
    .await?;
    let mut response = request_proxy.receive_signal("Response").await?;
    let proxy = desktop_proxy(connection, interface).await?;
    let returned: OwnedObjectPath = match (method, session) {
        ("Start", Some(session)) => proxy.call(method, &(session, "", options)).await?,
        (_, Some(session)) => proxy.call(method, &(session, options)).await?,
        (_, None) => proxy.call(method, &(options,)).await?,
    };
    if returned.as_str() != path {
        return Err(malformed("portal returned an unexpected request path"));
    }
    let message = response.next().await.ok_or(Error::Stopped)?;
    let (code, properties): (u32, Properties) = message.body().deserialize()?;
    match code {
        0 => Ok(properties),
        1 => Err(Error::Cancelled),
        _ => Err(Error::PermissionDenied),
    }
}

fn unique_token() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    format!("deskfleet_{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

fn malformed(message: &str) -> Error {
    Error::Unavailable(message.to_owned())
}

pub fn allocate_id(next: &mut u32) -> Result<u32> {
    let id = *next;
    *next = next
        .checked_add(1)
        .ok_or_else(|| malformed("source identifiers exhausted"))?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_ids_do_not_repeat_after_a_session_is_replaced() {
        let mut next = 1;
        let old = [
            allocate_id(&mut next).unwrap(),
            allocate_id(&mut next).unwrap(),
        ];
        let replacement = allocate_id(&mut next).unwrap();
        assert!(!old.contains(&replacement));
        let mut exhausted = u32::MAX;
        assert!(allocate_id(&mut exhausted).is_err());
    }

    #[test]
    fn source_parser_retains_v6_serial_and_logical_mapping_with_v5_fallback() {
        let properties: Properties = HashMap::from([
            (
                "position".into(),
                Variant::from((-1920i32, 0i32)).try_to_owned().unwrap(),
            ),
            (
                "size".into(),
                Variant::from((1920i32, 1080i32)).try_to_owned().unwrap(),
            ),
            ("pipewire-serial".into(), OwnedVariant::from(u64::MAX - 1)),
            (
                "mapping_id".into(),
                Variant::from("monitor-b").try_to_owned().unwrap(),
            ),
        ]);
        // Exercise the actual a(ua{sv}) response conversion before parsing it.
        let wire = Variant::from(vec![(42u32, properties), (43, HashMap::new())])
            .try_to_owned()
            .unwrap();
        let streams = Vec::<(u32, Properties)>::try_from(wire).unwrap();
        let sources = parse_sources(streams, &mut 1).unwrap();
        assert_eq!((sources[0].width, sources[0].height), (1920, 1080));
        assert_eq!(sources[0].position, Some((-1920, 0)));
        assert_eq!(sources[0].display_number, 1);
        assert_eq!(sources[0].name, None);
        assert_eq!(sources[0].pipewire_serial, Some(u64::MAX - 1));
        assert_eq!(sources[0].mapping_id.as_deref(), Some("monitor-b"));
        assert_eq!(sources[1].pipewire_serial, None);
        assert_eq!(sources[1].position, None);
        assert_eq!(sources[1].display_number, 2);
        assert_eq!(sources[1].node_id, 43);
        assert_ne!(sources[0].id, sources[1].id);
    }

    #[test]
    fn portal_mode_falls_back_to_screencast_only_without_remote_desktop_devices() {
        assert_eq!(
            select_portal_mode(Some((2, 3)), 7, 7).unwrap(),
            PortalMode::RemoteDesktop
        );
        // niri exposes static RemoteDesktop v2 with AvailableDeviceTypes=0.
        assert_eq!(
            select_portal_mode(Some((2, 0)), 7, 7).unwrap(),
            PortalMode::ScreenCastOnly
        );
        assert_eq!(
            select_portal_mode(Some((1, 3)), 7, 7).unwrap(),
            PortalMode::ScreenCastOnly
        );
        assert_eq!(
            select_portal_mode(None, 7, 7).unwrap(),
            PortalMode::ScreenCastOnly
        );
        assert!(select_portal_mode(Some((2, 3)), 0, 7).is_err());
        assert!(select_portal_mode(Some((2, 3)), 7, 1).is_err());
    }

    #[test]
    fn screen_capture_survives_when_pointer_regions_are_ambiguous() {
        let snapshot = granted_snapshot(true, false, true);
        assert!(snapshot.screen_capture);
        assert!(!snapshot.control);
        assert!(snapshot.persistent);
        assert_eq!(snapshot.status, PermissionStatus::Granted);
        assert!(!granted_snapshot(false, true, false).control);
    }
}
