//! System UI requests are scoped to an engine generation. ArkTS owns their
//! controllers on the window thread; late completions hold only weak routes.
//! Pure request/payload/picker helpers live in [`core`].

mod core;

use std::collections::BTreeMap;
use std::sync::{
    Mutex, Weak,
    atomic::{AtomicU32, Ordering},
};

use nsh_core::{Command, EventKind, EventPayload, PayloadValue};

#[allow(unused_imports)]
pub(crate) use self::core::{
    PickedHandle, format_ohos_open_filters, format_ohos_save_choices, parse_file_request_paths,
    validate_existing_file_request_path,
};
use self::core::{Request, insert_request};
use crate::app::{
    runtime::{Dispatcher, Message},
    session::{HostCommand, Services},
};

#[cfg_attr(not(feature = "clipboard"), allow(dead_code))]
pub(crate) use self::core::PasteTarget;

#[derive(Default)]
pub(crate) struct System {
    next: AtomicU32,
    requests: Mutex<BTreeMap<u32, Request<Dispatcher>>>,
    clipboard: crate::services::clipboard::Clipboard,
}

impl System {
    /// Writes plain text (and optional HTML) to the system clipboard on the serialized worker
    /// without emitting a `ClipboardWrite` receipt to core.
    pub(crate) fn copy_clipboard(
        &self,
        text: String,
        html: Option<String>,
    ) -> napi_ohos::Result<()> {
        self.clipboard.copy_text(text, html)
    }

    pub(crate) fn command(
        &self,
        host: &std::sync::Arc<Services>,
        route: Weak<Dispatcher>,
        command: Command,
    ) -> napi_ohos::Result<()> {
        use nsh_core::notifications::NotificationCommand as N;
        match command {
            Command::SetClipboardItem(item) => {
                return self.clipboard.write_text(route, item.text, item.html);
            }
            Command::SetClipboard(text) => {
                return self.clipboard.write_text(route, text, None);
            }
            Command::SetClipboardImage(uri) => {
                return self.clipboard.write_image(uri);
            }
            Command::ReadClipboard { id, has_only } => {
                return self.clipboard.read_text(host.clone(), route, id, has_only);
            }
            Command::ReadClipboardImage { id, has_only } => {
                return self.clipboard.read_image(host.clone(), route, id, has_only);
            }
            Command::ReadClipboardFiles { id } => {
                return self.clipboard.read_files(host.clone(), route, id);
            }
            _ => {}
        }
        let (kind, id, stream, data) = match command {
            Command::Notification(command) => {
                let (id, stream, data) = match command {
                    N::Permission { id, ask } => (
                        id,
                        false,
                        SystemCommand {
                            op: "notification-permission".into(),
                            ask: Some(ask),
                            ..Default::default()
                        },
                    ),
                    N::Show { id, notification } => (
                        id,
                        false,
                        SystemCommand {
                            op: "notification-show".into(),
                            name: Some(notification.id),
                            title: Some(notification.title),
                            body: Some(notification.body),
                            silent: Some(notification.silent),
                            ..Default::default()
                        },
                    ),
                    N::Close(name) => (
                        0,
                        false,
                        SystemCommand {
                            op: "notification-close".into(),
                            name: Some(name),
                            ..Default::default()
                        },
                    ),
                    N::SetBadge(count) => (
                        0,
                        false,
                        SystemCommand {
                            op: "notification-badge".into(),
                            count: Some(count),
                            ..Default::default()
                        },
                    ),
                    N::Listen => (0, true, SystemCommand::notification_listener(command)),
                    _ => {
                        return Err(napi_ohos::Error::from_reason(
                            "unsupported notification command",
                        ));
                    }
                };
                (EventKind::Notification, id, stream, data)
            }
            _ => return Err(napi_ohos::Error::from_reason("unsupported system command")),
        };
        let answer = !matches!(
            data.op.as_str(),
            "notification-close" | "notification-badge" | "notification-listen"
        );
        self.submit(
            host,
            Request {
                route,
                kind,
                id,
                stream,
                answer,
                paste: None,
            },
            data,
        )
    }

    pub(crate) fn open_app_settings(
        &self,
        host: &Services,
        route: Weak<Dispatcher>,
        id: u32,
    ) -> napi_ohos::Result<()> {
        self.submit(
            host,
            Request {
                route,
                kind: EventKind::OpenAppSettings,
                id,
                stream: false,
                answer: true,
                paste: None,
            },
            SystemCommand {
                op: "open-app-settings".into(),
                ..Default::default()
            },
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn paste_to_input(
        &self,
        host: &std::sync::Arc<Services>,
        route: Weak<Dispatcher>,
        node_id: u32,
        report_only: bool,
        paste_max_size: Option<u64>,
        expected_edit_gen: u64,
    ) -> napi_ohos::Result<()> {
        self.clipboard.paste_to_input(
            host.clone(),
            route,
            node_id,
            report_only,
            paste_max_size,
            expected_edit_gen,
        )
    }

    #[cfg(feature = "dev")]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn paste_to_input_for_test(
        &self,
        host: &std::sync::Arc<Services>,
        route: Weak<Dispatcher>,
        node_id: u32,
        report_only: bool,
        paste_max_size: Option<u64>,
        expected_edit_gen: u64,
    ) -> napi_ohos::Result<()> {
        self.clipboard.paste_to_input_for_test(
            host.clone(),
            route,
            node_id,
            report_only,
            paste_max_size,
            expected_edit_gen,
        )
    }

    pub(crate) fn file_request(
        &self,
        host: &Services,
        route: Weak<Dispatcher>,
        id: u32,
        request: nsh_core::file_dialog::FileRequest,
    ) -> napi_ohos::Result<()> {
        use nsh_core::file_dialog::FileRequest as F;
        let fail = |message: String| {
            if let Some(route) = route.upgrade() {
                route.send(Message::HostEvent(
                    EventKind::FileRequest,
                    EventPayload::file_failed(id, message),
                ));
            }
            Ok(())
        };
        let data = match request {
            F::OpenPath(path) => {
                if let Err(err) = validate_existing_file_request_path(&path) {
                    return fail(err);
                }
                SystemCommand {
                    op: "file-open-path".into(),
                    uri: Some(path.to_string_lossy().into_owned()),
                    ..Default::default()
                }
            }
            F::OpenDialog(dialog) => {
                let mode = match dialog.kind {
                    nsh_core::file_dialog::OpenDialogKind::Folders => "folders",
                    _ => "files",
                };
                let filters = format_ohos_open_filters(&dialog.filters);
                SystemCommand {
                    op: "file-open-dialog".into(),
                    name: Some(mode.into()),
                    count: Some(if dialog.multiple { 500 } else { 1 }),
                    paths: (!filters.is_empty()).then_some(filters),
                    uri: dialog.directory.map(|p| p.to_string_lossy().into_owned()),
                    title: dialog.title,
                    ..Default::default()
                }
            }
            F::SaveDialog(dialog) => {
                let choices = format_ohos_save_choices(&dialog.filters);
                SystemCommand {
                    op: "file-save-dialog".into(),
                    name: dialog.file_name,
                    paths: (!choices.is_empty()).then_some(choices),
                    uri: dialog.directory.map(|p| p.to_string_lossy().into_owned()),
                    title: dialog.title,
                    ..Default::default()
                }
            }
            F::RevealPath(path) => {
                if let Err(err) = validate_existing_file_request_path(&path) {
                    return fail(err);
                }
                SystemCommand {
                    op: "file-reveal-path".into(),
                    uri: Some(path.to_string_lossy().into_owned()),
                    ..Default::default()
                }
            }
            F::MoveToTrash(path) => {
                if let Err(err) = validate_existing_file_request_path(&path) {
                    return fail(err);
                }
                SystemCommand {
                    op: "file-move-to-trash".into(),
                    uri: Some(path.to_string_lossy().into_owned()),
                    ..Default::default()
                }
            }
            _ => return fail("unsupported file request on HarmonyOS".into()),
        };
        self.submit(
            host,
            Request {
                route,
                kind: EventKind::FileRequest,
                id,
                stream: false,
                answer: true,
                paste: None,
            },
            data,
        )
    }

    #[cfg(feature = "clipboard")]
    pub(crate) fn submit_clipboard_fallback(
        &self,
        host: &Services,
        route: Weak<Dispatcher>,
        id: u32,
        op: &str,
        paste: Option<PasteTarget>,
    ) -> napi_ohos::Result<()> {
        let max_bytes = paste
            .as_ref()
            .and_then(|p| p.paste_max_size)
            .map(|m| m as f64);
        self.submit(
            host,
            Request {
                route,
                kind: EventKind::Clipboard,
                id,
                stream: false,
                answer: paste.is_none(),
                paste,
            },
            SystemCommand {
                op: op.into(),
                max_bytes,
                ..Default::default()
            },
        )
    }

    #[cfg(feature = "clipboard")]
    pub(crate) fn submit_open_pasted_uris(
        &self,
        host: &Services,
        route: Weak<Dispatcher>,
        payload_json: String,
        paste: PasteTarget,
    ) -> napi_ohos::Result<()> {
        let max_bytes = paste.paste_max_size.map(|m| m as f64);
        self.submit(
            host,
            Request {
                route,
                kind: EventKind::Clipboard,
                id: 0,
                stream: false,
                answer: false,
                paste: Some(paste),
            },
            SystemCommand {
                op: "open-pasted-uris".into(),
                text: Some(payload_json),
                max_bytes,
                ..Default::default()
            },
        )
    }

    fn submit(
        &self,
        host: &Services,
        request: Request<Dispatcher>,
        data: SystemCommand,
    ) -> napi_ohos::Result<()> {
        let key = match self
            .next
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
        {
            Ok(previous) => previous + 1,
            Err(_) => {
                let message = "system request IDs exhausted";
                Self::deliver(
                    request,
                    SystemEvent::failure(message, "ERR_NSH_QUOTA_EXCEEDED"),
                    crate::input::editor_state::PastedFilesPayload::new(None),
                );
                return Err(napi_ohos::Error::from_reason(message));
            }
        };
        let admitted = insert_request(
            &mut self.requests.lock().unwrap(),
            key,
            request.clone(),
            |d| d.live.load(Ordering::Acquire),
        );
        if let Err(message) = admitted {
            Self::deliver(
                request,
                SystemEvent::failure(&message, "ERR_NSH_QUOTA_EXCEEDED"),
                crate::input::editor_state::PastedFilesPayload::new(None),
            );
            return Err(napi_ohos::Error::from_reason(message));
        }
        if let Err(error) = host.send_host_command(HostCommand {
            kind: "system".into(),
            open_id: Some(key),
            system: Some(data),
            ..Default::default()
        }) {
            self.complete(
                key,
                SystemEvent::failure(&error.to_string(), "ERR_NSH_HOST_ERROR"),
                crate::input::editor_state::PastedFilesPayload::new(None),
            );
            return Err(error);
        }
        Ok(())
    }

    pub(crate) fn complete(
        &self,
        key: u32,
        value: SystemEvent,
        pasted_files: crate::input::editor_state::PastedFilesPayload,
    ) {
        let request = {
            let mut requests = self.requests.lock().unwrap();
            let Some(request) = requests.get(&key).cloned() else {
                return;
            };
            if !request.stream || value.phase.as_deref() == Some("end") {
                requests.remove(&key);
            }
            request
        };
        Self::deliver(request, value, pasted_files);
    }

    fn deliver(
        request: Request<Dispatcher>,
        value: SystemEvent,
        pasted_files: crate::input::editor_state::PastedFilesPayload,
    ) {
        let Some(route) = request
            .route
            .upgrade()
            .filter(|d| d.live.load(Ordering::Acquire))
        else {
            return;
        };
        if let Some(PasteTarget {
            node_id,
            report_only,
            paste_max_size: _,
            expected_edit_gen,
        }) = request.paste
        {
            let text = value.text.unwrap_or_default();
            let html = value.html.filter(|s| !s.is_empty());
            let files = value.files.filter(|s| !s.is_empty());
            let image = value.uri.filter(|s| !s.is_empty());
            let image_too_large = value
                .too_large
                .filter(|v| v.is_finite() && *v > 0.0)
                .map(|v| v.round() as u64);
            if !text.is_empty()
                || html.is_some()
                || files.is_some()
                || pasted_files.is_some()
                || image.is_some()
                || image_too_large.is_some()
            {
                route.send(Message::InputPaste {
                    id: node_id,
                    text,
                    html,
                    files,
                    pasted_files,
                    image,
                    image_too_large,
                    report_only,
                    expected_edit_gen,
                });
            }
            return;
        }
        drop(pasted_files);
        let payload = if request.kind == EventKind::FileRequest {
            match value.error {
                Some(error) => EventPayload::file_failed(request.id, error),
                None => EventPayload::file_answer(
                    request.id,
                    parse_file_request_paths(value.files.as_deref()),
                ),
            }
        } else if request.kind == EventKind::Clipboard {
            if let Some(error) = value.error.as_deref() {
                log::warn!("OHOS clipboard request failed: {error}");
            }
            clipboard_payload(request.id, value)
        } else if request.kind == EventKind::OpenAppSettings {
            EventPayload::Map(vec![
                ("id", PayloadValue::Number(f64::from(request.id))),
                (
                    "opened",
                    PayloadValue::Bool(value.error.is_none() && value.opened.unwrap_or(false)),
                ),
            ])
        } else {
            if let Some(error) = value.error.as_deref() {
                route.send(Message::Error(format!("system service: {error}")));
            }
            let Some(payload) = request.map_payload(value.into_core()) else {
                return;
            };
            payload
        };
        route.send(Message::HostEvent(request.kind, payload));
    }

    pub(crate) fn retire(&self, host: &Services, route: &Weak<Dispatcher>) {
        let retired: Vec<u32> = {
            let mut requests = self.requests.lock().unwrap();
            let keys = requests
                .iter()
                .filter_map(|(&key, r)| Weak::ptr_eq(&r.route, route).then_some(key))
                .collect::<Vec<_>>();
            for key in &keys {
                requests.remove(key);
            }
            keys
        };
        for key in retired {
            let _ = host.send_host_command(HostCommand {
                kind: "system-cancel".into(),
                open_id: Some(key),
                ..Default::default()
            });
        }
    }
}

/// Typed SDK request; fields cross N-API directly without a JSON envelope.
#[napi_derive_ohos::napi(object)]
#[derive(Clone, Debug, Default)]
pub(crate) struct SystemCommand {
    pub op: String,
    pub paths: Option<Vec<String>>,
    pub text: Option<String>,
    pub uri: Option<String>,
    pub name: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub silent: Option<bool>,
    pub count: Option<u32>,
    pub max_bytes: Option<f64>,
    pub ask: Option<bool>,
    pub lang: Option<String>,
    pub interim: Option<bool>,
    pub ephemeral: Option<bool>,
}

impl SystemCommand {
    fn notification_listener(command: nsh_core::notifications::NotificationCommand) -> Self {
        debug_assert!(matches!(
            command,
            nsh_core::notifications::NotificationCommand::Listen
        ));
        Self {
            op: "notification-listen".into(),
            ..Default::default()
        }
    }
}

/// Typed completion shared by clipboard, notification and system services.
#[napi_derive_ohos::napi(object)]
#[derive(Clone, Debug, Default)]
pub(crate) struct SystemEvent {
    pub permission: Option<String>,
    pub shown: Option<bool>,
    pub opened: Option<bool>,
    pub pressed: Option<String>,
    pub has: Option<bool>,
    pub denied: Option<bool>,
    pub text: Option<String>,
    pub html: Option<String>,
    pub uri: Option<String>,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub too_large: Option<f64>,
    pub files: Option<String>,
    pub pasted_files: Option<String>,
    pub error: Option<String>,
    pub code: Option<String>,
    pub phase: Option<String>,
    #[napi(js_name = "final")]
    pub is_final: Option<bool>,
}

impl SystemEvent {
    fn failure(message: &str, code: &str) -> Self {
        Self {
            error: Some(message.into()),
            code: Some(code.into()),
            phase: Some("end".into()),
            ..Default::default()
        }
    }

    fn into_core(self) -> core::SystemEvent {
        core::SystemEvent {
            permission: self.permission,
            shown: self.shown,
            opened: self.opened,
            pressed: self.pressed,
            has: self.has,
            denied: self.denied,
            text: self.text,
            html: self.html,
            uri: self.uri,
            width: self.width,
            height: self.height,
            too_large: self.too_large,
            files: self.files,
            error: self.error,
            code: self.code,
            phase: self.phase,
        }
    }
}

#[napi_derive_ohos::napi(object)]
pub(crate) struct PickedDescriptor {
    pub fd: i32,
    pub name: String,
}

impl PickedDescriptor {
    pub(crate) fn retain(self) -> std::io::Result<PickedHandle> {
        core::retain_picked_fd(self.fd, self.name)
    }
}

pub(crate) fn read_picked(
    picked: Vec<PickedHandle>,
    request: &nsh_core::picker::Pick,
) -> Vec<nsh_core::picker::PickedFile> {
    core::read_picked_with(picked, request, crate::extensions::prepare_image_owned)
}

pub(crate) fn clipboard_payload(id: u32, value: SystemEvent) -> nsh_core::EventPayload {
    core::clipboard_payload(id, value.into_core())
}
