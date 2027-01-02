//! One NSH SDK call per mount or native input turn; failed retirement keeps its owner.

#[cfg(feature = "webview")]
use crate::interop::sdk::{WebCommand, WebSettings};
use crate::interop::{
    attachment::NativeAttachment,
    sdk::{Batch, EditorCommand, EditorSettings, ViewOptions},
};

impl crate::render::mount::UiContext {
    pub(crate) fn editor_update(&self, settings: EditorSettings) {
        let mut pending = self.arkui.borrow_mut();
        let wake = pending.is_empty();
        if let Some(old) = pending
            .editors
            .iter_mut()
            .find(|old| old.target_id == settings.target_id)
        {
            *old = settings;
        } else {
            pending.editors.push(settings);
        }
        drop(pending);
        if wake {
            self.editor_wake();
        }
    }
    pub(crate) fn editor_command(&self, command: EditorCommand) {
        let mut pending = self.arkui.borrow_mut();
        if command.kind == "cursor"
            && pending
                .commands
                .iter()
                .any(|old| old.target_id == command.target_id && old.kind == "cursor")
        {
            return;
        }
        let wake = pending.is_empty();
        pending.commands.push(command);
        drop(pending);
        if wake {
            self.editor_wake();
        }
    }
    pub(crate) fn editor_remove(&self, target: NativeAttachment) {
        let id = target.id();
        let mut pending = self.arkui.borrow_mut();
        pending.editors.retain(|update| update.target_id != id);
        pending.commands.retain(|command| command.target_id != id);
        drop(pending);
        let target = self.retire_unattached(target, false);
        if let Some(target) = target {
            let mut pending = self.arkui.borrow_mut();
            if !pending.remove_editors.contains(&id) {
                pending.remove_editors.push(id);
            }
            drop(pending);
            self.arkui_views.borrow_mut().push(target);
        }
        self.editor_wake();
    }
    #[cfg(feature = "webview")]
    pub(crate) fn web_update(&self, settings: WebSettings) {
        let mut pending = self.arkui.borrow_mut();
        let wake = pending.is_empty();
        if let Some(old) = pending
            .webs
            .iter_mut()
            .find(|old| old.target_id == settings.target_id)
        {
            *old = settings;
        } else {
            pending.webs.push(settings);
        }
        drop(pending);
        if wake {
            self.editor_wake();
        }
    }
    #[cfg(feature = "webview")]
    pub(crate) fn web_command(&self, command: WebCommand) {
        let mut pending = self.arkui.borrow_mut();
        let wake = pending.is_empty();
        pending.web_commands.push(command);
        drop(pending);
        if wake {
            self.editor_wake();
        }
    }
    #[cfg(feature = "webview")]
    pub(crate) fn web_remove(&self, target: NativeAttachment) {
        let id = target.id();
        let mut pending = self.arkui.borrow_mut();
        pending.webs.retain(|update| update.target_id != id);
        pending
            .web_commands
            .retain(|command| command.target_id != id);
        drop(pending);
        // ArkTS can already own a WebEntry while its first frame callback is pending.
        let target = self.retire_unattached(target, true);
        if let Some(target) = target {
            let mut pending = self.arkui.borrow_mut();
            if !pending.remove_webs.contains(&id) {
                pending.remove_webs.push(id);
            }
            drop(pending);
            self.arkui_views.borrow_mut().push(target);
        }
        self.editor_wake();
    }
    fn retire_unattached(
        &self,
        target: NativeAttachment,
        mount_can_be_deferred: bool,
    ) -> Option<NativeAttachment> {
        let host_active = self.host.check().is_ok();
        if host_active && !matches!(target.with_child(|_| ()), Ok(None)) {
            return Some(target);
        }
        // Release native node handles before recursive disposal. A deferred builder
        // still needs its removal turn and a valid target ID for retirement.
        if let Err(error) = target.invalidate() {
            log::error!("OHOS attachment retirement failed; retaining owner: {error}");
            return Some(target);
        }
        (host_active && mount_can_be_deferred).then_some(target)
    }
    fn editor_wake(&self) {
        if !self.flushing_batch.get()
            && let Some(route) = self.dispatcher.upgrade()
        {
            route.send(crate::app::runtime::Message::Arkui);
        }
    }
    pub(crate) fn flush_arkui(&self) -> crate::render::node::Result<()> {
        if self.host.check().is_err() {
            return Ok(());
        }
        if let Some(scene) = self.scene.borrow().as_ref() {
            scene.prepare();
        }
        let owners: Vec<_> = {
            let mut nodes = self.composite_nodes.borrow_mut();
            nodes.retain(|node| node.strong_count() != 0);
            nodes
                .iter()
                .filter_map(std::rc::Weak::upgrade)
                .filter(|owner| owner.composite_dirty.get())
                .collect()
        };
        for owner in owners {
            if owner.composite_dirty.get() {
                owner.update_wrapper()?;
            }
        }
        loop {
            let dirty = std::mem::take(&mut *self.accessibility_dirty.borrow_mut());
            if dirty.is_empty() {
                break;
            }
            for owner in dirty.into_iter().filter_map(|node| node.upgrade()) {
                owner.accessibility_state.flush(&owner)?;
            }
        }
        let batch = std::mem::take(&mut *self.arkui.borrow_mut());
        if !batch.is_empty() {
            // Take only this call's owners; synchronous callbacks may enqueue a later batch.
            let retired = std::mem::take(&mut *self.arkui_views.borrow_mut());
            if let Err(error) = crate::interop::sdk::apply(self, batch.clone()) {
                // A synchronous native callback may have queued fresher state during this call.
                let mut pending = self.arkui.borrow_mut();
                for update in batch.editors {
                    if !pending
                        .editors
                        .iter()
                        .any(|next| next.target_id == update.target_id)
                        && !pending.remove_editors.contains(&update.target_id)
                    {
                        pending.editors.push(update);
                    }
                }
                for update in batch.views {
                    if !pending
                        .views
                        .iter()
                        .any(|next| next.target_id == update.target_id)
                        && !pending.remove_views.contains(&update.target_id)
                    {
                        pending.views.push(update);
                    }
                }
                for update in batch.webs {
                    if !pending
                        .webs
                        .iter()
                        .any(|next| next.target_id == update.target_id)
                        && !pending.remove_webs.contains(&update.target_id)
                    {
                        pending.webs.push(update);
                    }
                }
                let mut commands = batch.commands;
                commands.append(&mut pending.commands);
                pending.commands = commands;
                let mut web_commands = batch.web_commands;
                web_commands.append(&mut pending.web_commands);
                pending.web_commands = web_commands;
                for id in batch.remove_editors {
                    if !pending.remove_editors.contains(&id) {
                        pending.remove_editors.push(id);
                    }
                }
                for id in batch.remove_views {
                    if !pending.remove_views.contains(&id) {
                        pending.remove_views.push(id);
                    }
                }
                for id in batch.remove_webs {
                    if !pending.remove_webs.contains(&id) {
                        pending.remove_webs.push(id);
                    }
                }
                self.arkui_views.borrow_mut().extend(retired);
                return Err(error);
            }
            drop(retired);
        }
        let focus = std::mem::take(&mut *self.accessibility_focus.borrow_mut());
        for owner in focus.into_iter().filter_map(|owner| owner.upgrade()) {
            if owner.visible_in_tree() {
                #[cfg(feature = "api-23")]
                if owner.kind == nsh_core::ViewKind::Input && owner.has_accessibility_provider() {
                    owner.accessibility_provider.send_event(
                        ohos_accessibility_binding::EventType::RequestAccessibilityFocus,
                    )?;
                    continue;
                }
                let (id, custom_id) = owner.accessibility_custom_id()?;
                self.host.accessibility_event(
                    self.dispatcher.clone(),
                    None,
                    Some(i64::from(id)),
                    Some(custom_id),
                )?;
            }
        }
        Ok(())
    }
    pub(crate) fn view_update(&self, settings: ViewOptions) {
        let mut pending = self.arkui.borrow_mut();
        let wake = pending.is_empty();
        if let Some(old) = pending
            .views
            .iter_mut()
            .find(|old| old.target_id == settings.target_id)
        {
            *old = settings;
        } else {
            pending.views.push(settings);
        }
        drop(pending);
        if wake {
            self.editor_wake();
        }
    }
    pub(crate) fn view_remove(&self, target: NativeAttachment) {
        let id = target.id();
        self.arkui
            .borrow_mut()
            .views
            .retain(|update| update.target_id != id);
        if let Some(target) = self.retire_unattached(target, false) {
            let mut pending = self.arkui.borrow_mut();
            if !pending.remove_views.contains(&id) {
                pending.remove_views.push(id);
            }
            drop(pending);
            self.arkui_views.borrow_mut().push(target);
        }
        self.editor_wake();
    }
}

pub(crate) fn empty_batch() -> std::cell::RefCell<Batch> {
    std::cell::RefCell::default()
}
