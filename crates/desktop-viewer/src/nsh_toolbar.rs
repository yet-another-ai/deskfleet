//! GPUI host for the shared NSH TSX remote desktop controls.

use std::sync::OnceLock;

use nsh_platform_gpui::{App, AppOptions, AppView, gpui};

pub(crate) use crate::nsh_controls::{ToolbarAction, ToolbarState};
use crate::nsh_tsx::{ControlsSlot, ui_sets};

pub(crate) fn ensure_ui_sets() {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| nsh_platform_gpui::set_ui_sets(ui_sets()));
}

pub(crate) struct Toolbar {
    pub(crate) view: gpui::Entity<AppView>,
    slot: ControlsSlot,
}

impl Toolbar {
    pub(crate) fn new(
        window: &mut gpui::Window,
        cx: &mut gpui::App,
        initial: ToolbarState,
        on_action: impl Fn(ToolbarAction) + Send + Sync + 'static,
        on_region: impl Fn(bool) + Send + Sync + 'static,
    ) -> Self {
        use gpui::AppContext as _;
        ensure_ui_sets();
        let slot = ControlsSlot::with_region_listener(initial, on_action, on_region);
        let bundle = slot.bundle();
        let options = AppOptions {
            app_id: "io.github.yet_another_ai.deskfleet.viewer".into(),
            inline_root: true,
            transparent: true,
            ..AppOptions::default()
        };
        let view = cx.new(|cx| {
            let view = AppView::new(options, window, cx);
            view.on_error(|message| tracing::error!(%message, "native desktop controls"));
            view.load(App::Js(bundle));
            view
        });
        Self { view, slot }
    }

    pub(crate) fn update(&self, state: ToolbarState) {
        self.slot.update(state);
    }

    pub(crate) fn capturing(&self) -> bool {
        self.slot.capturing()
    }

    pub(crate) fn hits(
        &self,
        content: gpui::Bounds<gpui::Pixels>,
        position: gpui::Point<gpui::Pixels>,
    ) -> bool {
        self.slot.hits(
            f32::from(position.x - content.origin.x),
            f32::from(position.y - content.origin.y),
        )
    }

    pub(crate) fn focus_handle(&self, cx: &gpui::App) -> gpui::FocusHandle {
        use gpui::Focusable as _;
        self.view.read(cx).focus_handle(cx)
    }
}
