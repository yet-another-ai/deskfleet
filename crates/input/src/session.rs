use crate::{Backend, InputError, InputEvent, Result, TextInputFocus};

pub(super) struct Controller<B: Backend> {
    backend: B,
    keys: Vec<String>,
    buttons: Vec<u8>,
    desktop_reset_pending: bool,
    last_clipboard: Option<String>,
    last_text_input_focus: Option<TextInputFocus>,
    text_input_focus_dirty: bool,
    primary_click_pending: bool,
}

impl<B: Backend> Controller<B> {
    pub(super) fn new(backend: B) -> Self {
        Self {
            backend,
            keys: Vec::new(),
            buttons: Vec::new(),
            desktop_reset_pending: false,
            last_clipboard: None,
            last_text_input_focus: None,
            text_input_focus_dirty: false,
            primary_click_pending: false,
        }
    }

    pub(super) fn handle(&mut self, event: InputEvent) -> Result<()> {
        let result = event
            .validate()
            .and_then(|()| self.refresh_desktop())
            .and_then(|()| self.apply(event));
        if result.is_err()
            && let Err(error) = self.release_all()
        {
            tracing::warn!(%error, "desktop input cleanup failed");
        }
        result
    }

    fn prepare_desktop(&mut self) -> Result<()> {
        if self.backend.prepare()? {
            self.last_clipboard = None;
            self.text_input_focus_dirty = true;
            self.primary_click_pending = false;
            self.desktop_reset_pending = true;
        }
        Ok(())
    }

    pub(super) fn refresh_desktop(&mut self) -> Result<()> {
        self.prepare_desktop()?;
        if self.desktop_reset_pending {
            self.release_held()?;
            self.desktop_reset_pending = false;
        }
        Ok(())
    }

    pub(super) fn poll_clipboard(&mut self) -> Result<Option<String>> {
        let Some(text) = self.backend.poll_clipboard()? else {
            return Ok(None);
        };
        if text.is_empty()
            || text.len() > crate::MAX_CLIPBOARD_BYTES
            || self.last_clipboard.as_deref() == Some(text.as_str())
        {
            return Ok(None);
        }
        self.last_clipboard = Some(text.clone());
        Ok(Some(text))
    }

    pub(super) fn poll_text_input_focus(&mut self) -> Option<TextInputFocus> {
        let focus = self.backend.poll_text_input_focus()?;
        // A pending background sample hasn't observed the click yet.
        let clicked = std::mem::take(&mut self.primary_click_pending);
        let state = TextInputFocus {
            focused: focus.focused,
            secure: focus.secure,
            activated: false,
        };
        let pointer_activated =
            state.focused && clicked && self.backend.pointer_in_focused_text_input() != Some(false);
        let force_emit = std::mem::take(&mut self.text_input_focus_dirty);
        match (self.last_text_input_focus, force_emit) {
            (None, _) if !state.focused => {
                self.last_text_input_focus = Some(state);
                None
            }
            (Some(previous), true) if !previous.focused && !state.focused => None,
            (Some(previous), false) if previous == state => {
                pointer_activated.then_some(TextInputFocus {
                    activated: true,
                    ..state
                })
            }
            _ => {
                self.last_text_input_focus = Some(state);
                Some(TextInputFocus {
                    activated: pointer_activated,
                    ..state
                })
            }
        }
    }

    fn apply(&mut self, event: InputEvent) -> Result<()> {
        match event {
            InputEvent::PointerMove { x, y } => self.backend.move_pointer(x, y),
            InputEvent::PointerButton {
                button,
                pressed,
                x,
                y,
            } => {
                // Even a click without an earlier pointer move targets its own position.
                self.backend.move_pointer(x, y)?;
                let held = self.buttons.contains(&button);
                if pressed == held {
                    return Ok(());
                }
                self.backend.button(button, pressed)?;
                if pressed {
                    self.buttons.push(button);
                } else {
                    self.buttons.retain(|value| *value != button);
                    if button == 0 {
                        self.primary_click_pending = true;
                    }
                }
                Ok(())
            }
            InputEvent::Wheel { delta_x, delta_y } => self.backend.wheel(delta_x, delta_y),
            InputEvent::Key {
                code,
                pressed,
                repeat,
            } => {
                let held = self.keys.contains(&code);
                // Ignore releases of local keys and stale auto-repeat after focus loss.
                if (!pressed || repeat) && !held || pressed && held && !repeat {
                    return Ok(());
                }
                match self.backend.key(&code, pressed, repeat) {
                    // Mapping misses do not disturb other held keys or buttons.
                    Err(InputError::UnsupportedKey) => return Ok(()),
                    result => result?,
                }
                if pressed && !held {
                    self.keys.push(code);
                } else if !pressed {
                    self.keys.retain(|value| value != &code);
                }
                Ok(())
            }
            InputEvent::SecureAttention => {
                self.release_all()?;
                self.backend.secure_attention()
            }
            InputEvent::Clipboard { text } => {
                if self.last_clipboard.as_deref() == Some(text.as_str())
                    && self.backend.clipboard_unchanged()
                {
                    return Ok(());
                }
                match self.backend.set_clipboard(&text) {
                    Ok(()) => {
                        self.last_clipboard = Some(text);
                        Ok(())
                    }
                    // Clipboard sync is best-effort; a contended or unsupported
                    // clipboard must not drop held keys or tear down control.
                    Err(InputError::Unsupported(_)) => Ok(()),
                    Err(error) => {
                        tracing::debug!(%error, "desktop clipboard update failed");
                        Ok(())
                    }
                }
            }
            InputEvent::Text { text } => self.backend.text(&text),
            InputEvent::ReleaseAll => self.release_all(),
        }
    }

    pub(super) fn release_all(&mut self) -> Result<()> {
        self.primary_click_pending = false;
        let prepared = self.prepare_desktop();
        // A failed rebind leaves the previous desktop selected. Still attempt
        // every release there, including during disconnect and Drop cleanup.
        let released = self.release_held();
        // A rejected event can leave releases pending without a desktop switch.
        // Retry them on idle refresh or before allowing subsequent input.
        self.desktop_reset_pending = released.is_err();
        prepared.and(released)
    }

    fn release_held(&mut self) -> Result<()> {
        let mut first_error = None;
        // Reverse press order releases ordinary keys before earlier modifiers.
        for index in (0..self.keys.len()).rev() {
            match self.backend.key(&self.keys[index], false, false) {
                Ok(()) => {
                    self.keys.remove(index);
                }
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }
        for index in (0..self.buttons.len()).rev() {
            match self.backend.button(self.buttons[index], false) {
                Ok(()) => {
                    self.buttons.remove(index);
                }
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }
        first_error.map_or(Ok(()), Err)
    }
}

impl<B: Backend> Drop for Controller<B> {
    fn drop(&mut self) {
        if let Err(error) = self.release_all() {
            tracing::warn!(%error, "desktop input release on close failed");
        }
    }
}

#[cfg(test)]
mod observers;
#[cfg(test)]
mod tests;
