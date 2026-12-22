//! Standalone GPUI + NSH exit-confirmation dialog driven over stdin/stdout JSON lines.

use std::cell::RefCell;
use std::io::{self, BufRead, Write};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use deskfleet_desktop_viewer::window_branding::{self, WindowIcon};
use gpui::{
    ActivationPolicy, AppContext, Bounds, Context, Entity, Focusable, IntoElement, ParentElement,
    Render, Styled, Window, WindowBounds, WindowOptions, div, px, size,
};
use nsh_engine::{Bundle, HostChannel};
use nsh_platform_gpui::{App, AppOptions, AppView};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::Error;

const EXIT_PROMPT_JS: &str = include_str!(concat!(env!("OUT_DIR"), "/exit_prompt.js"));
const EXIT_PROMPT_CAPABILITIES_JSON: &str =
    r#"{"host":["ready","confirm","cancel","openSession"]}"#;
const WINDOW_WIDTH: f32 = 416.0;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum HostCommand {
    Show { prompt: Value },
    Focus,
    Close,
}

#[derive(Clone)]
struct EventSink {
    stdout: Arc<Mutex<io::Stdout>>,
    settled: Arc<AtomicBool>,
}

impl EventSink {
    fn new() -> Self {
        Self {
            stdout: Arc::new(Mutex::new(io::stdout())),
            settled: Arc::new(AtomicBool::new(false)),
        }
    }

    fn emit(&self, event: Value) {
        if let (Ok(line), Ok(mut out)) = (serde_json::to_string(&event), self.stdout.lock()) {
            let _ = writeln!(out, "{line}");
            let _ = out.flush();
        }
    }

    fn settle(&self, event: Value) {
        if !self.settled.swap(true, Ordering::AcqRel) {
            self.emit(event);
        }
    }
}

fn window_height(prompt: &Value) -> f32 {
    let sessions = prompt["sessions"].as_array();
    let list_height = match sessions {
        Some(items) if !items.is_empty() => {
            let rows_height: f32 = items
                .iter()
                .map(|item| {
                    if item["subtitle"].as_str().is_some_and(|s| !s.is_empty()) {
                        56.0
                    } else {
                        40.0
                    }
                })
                .sum();
            let dividers = items.len().saturating_sub(1) as f32;
            (rows_height + dividers + 2.0).min(256.0)
        }
        _ => 42.0,
    };
    let extra_desc_line = prompt["description"]
        .as_str()
        .is_some_and(|text| text.chars().count() > 54);
    let checkbox = if prompt["autoContinueLabel"].is_string() {
        36.0
    } else {
        0.0
    };
    // 24 (pad-t) + 24 (title) + 6 (gap) + 21 (desc) + 16 (list mt) + list
    // + checkbox + 24 (actions mt) + 32 (buttons) + 24 (pad-b) = 171 + list + checkbox
    171.0 + if extra_desc_line { 21.0 } else { 0.0 } + list_height + checkbox
}

fn read_initial_prompt() -> Result<Option<Value>, Error> {
    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<HostCommand>(&line)? {
            HostCommand::Show { prompt } => return Ok(Some(prompt)),
            HostCommand::Close => return Ok(None),
            HostCommand::Focus => {}
        }
    }
    Ok(None)
}

fn spawn_stdin_reader(tx: async_channel::Sender<HostCommand>) {
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            if line.trim().is_empty() {
                continue;
            }
            if let Ok(command) = serde_json::from_str::<HostCommand>(&line) {
                let closing = matches!(command, HostCommand::Close);
                if tx.send_blocking(command).is_err() || closing {
                    return;
                }
            }
        }
        let _ = tx.send_blocking(HostCommand::Close);
    });
}

fn ensure_ui_sets() {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| nsh_platform_gpui::set_ui_sets(vec![nsh_base::registry()]));
}

struct ExitPromptWindow {
    view: Entity<AppView>,
    sink: EventSink,
    icon: Option<WindowIcon>,
}

impl ExitPromptWindow {
    fn new(
        initial: Value,
        commands: async_channel::Receiver<HostCommand>,
        sink: EventSink,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Self, Error> {
        let icon = WindowIcon::new(window).ok();
        let host = HostChannel::new();
        host.set_params(Map::from_iter([("prompt".to_owned(), initial)]));

        let (quit_tx, quit_rx) = async_channel::bounded::<()>(1);
        let ready_sink = sink.clone();
        host.handle("ready", move |call| {
            ready_sink.emit(json!({ "type": "ready" }));
            call.resolve(Value::Null);
        });
        for name in ["confirm", "cancel", "openSession"] {
            let sink = sink.clone();
            let quit_tx = quit_tx.clone();
            host.handle(name, move |call| {
                let mut payload = call.data().as_object().cloned().unwrap_or_default();
                payload.insert("type".to_owned(), Value::String(name.to_owned()));
                sink.settle(Value::Object(payload));
                call.resolve(Value::Null);
                let _ = quit_tx.try_send(());
            });
        }

        let bundle = Bundle::source(EXIT_PROMPT_JS.to_owned())
            .with_capabilities_json(Some(EXIT_PROMPT_CAPABILITIES_JSON))
            .map_err(|err| format!("exit-prompt capabilities: {err}"))?;
        let options = AppOptions {
            app_id: "io.github.yet_another_ai.deskfleet.exit-prompt".into(),
            inline_root: true,
            host,
            ..AppOptions::default()
        };
        let error_sink = sink.clone();
        let view = cx.new(|cx| {
            let view = AppView::new(options, window, cx);
            view.on_error(move |message| {
                tracing::error!(%message, "native exit-prompt UI error");
                error_sink.settle(json!({ "type": "error", "error": message }));
                let _ = quit_tx.try_send(());
            });
            view.load(App::Js(bundle));
            view
        });
        window.focus(&view.read(cx).focus_handle(cx), cx);

        let close_sink = sink.clone();
        window.on_window_should_close(cx, move |_window, _cx| {
            close_sink.settle(json!({ "type": "cancel" }));
            true
        });

        cx.spawn_in(window, async move |entity, cx| {
            while let Ok(command) = commands.recv().await {
                let ok = entity.update_in(cx, |this, window, cx| match command {
                    HostCommand::Focus | HostCommand::Show { .. } => {
                        if let Some(icon) = &this.icon {
                            icon.raise();
                        }
                        window.activate_window();
                        cx.activate(true);
                    }
                    HostCommand::Close => {
                        this.sink.settled.store(true, Ordering::Release);
                        cx.quit();
                    }
                });
                if ok.is_err() {
                    break;
                }
            }
        })
        .detach();

        cx.spawn_in(window, async move |_entity, cx| {
            if quit_rx.recv().await.is_ok() {
                let _ = cx.update(|_window, cx| cx.quit());
            }
        })
        .detach();

        if let Some(icon) = &icon {
            icon.raise();
        }

        Ok(Self { view, sink, icon })
    }
}

impl Render for ExitPromptWindow {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(self.view.clone())
    }
}

pub fn run() -> Result<(), Error> {
    let Some(initial) = read_initial_prompt()? else {
        return Ok(());
    };
    let sink = EventSink::new();
    let (cmd_tx, cmd_rx) = async_channel::unbounded();
    spawn_stdin_reader(cmd_tx);

    let icon = window_branding::icon()?;
    let height = window_height(&initial);
    let error: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));
    let window_error = error.clone();
    let open_sink = sink.clone();

    ensure_ui_sets();
    gpui_platform::application().run(move |cx| {
        cx.set_activation_policy(ActivationPolicy::Accessory);
        cx.set_app_identity(window_branding::APP_ID, "DeskFleet");
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();

        let open_error = window_error.clone();
        let build_sink = open_sink.clone();
        let opening = cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
                    None,
                    size(px(WINDOW_WIDTH), px(height)),
                    cx,
                ))),
                titlebar: None,
                window_decorations: Some(gpui::WindowDecorations::Client),
                is_resizable: false,
                is_minimizable: false,
                app_id: Some(window_branding::APP_ID.into()),
                icon,
                window_min_size: Some(size(px(WINDOW_WIDTH), px(200.0))),
                inactive_frame_interval: None,
                ..Default::default()
            },
            move |window, cx| {
                cx.new(|cx| {
                    ExitPromptWindow::new(initial, cmd_rx, build_sink.clone(), window, cx)
                        .expect("initialize native exit-prompt window")
                })
            },
        );
        cx.spawn(async move |cx| {
            if let Err(reason) = opening.await {
                let message = reason.to_string();
                open_sink.settle(json!({ "type": "error", "error": message }));
                *open_error.borrow_mut() = Some(message);
                cx.update(|cx| cx.quit());
            }
        })
        .detach();
        cx.activate(true);
    });

    if let Some(message) = error.take() {
        return Err(message.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_host_commands_and_bounds_window_height() {
        assert!(matches!(
            serde_json::from_str::<HostCommand>(r#"{"type":"focus"}"#).expect("focus"),
            HostCommand::Focus
        ));
        assert!(matches!(
            serde_json::from_str::<HostCommand>(r#"{"type":"close"}"#).expect("close"),
            HostCommand::Close
        ));
        let single = json!({ "sessions": [{}] });
        let with_checkbox = json!({ "sessions": [{ "subtitle": "deskfleet" }], "autoContinueLabel": "Auto-continue" });
        let many = json!({ "sessions": vec![json!({ "subtitle": "deskfleet" }); 20], "autoContinueLabel": "Auto-continue" });
        assert_eq!(window_height(&single), 213.0);
        assert_eq!(window_height(&with_checkbox), 265.0);
        assert_eq!(window_height(&many), 463.0);
    }
}
