use std::collections::{BTreeMap, BTreeSet};

use x11rb::connection::Connection as _;
use x11rb::protocol::xkb::ConnectionExt as _;
use x11rb::protocol::xproto::{
    BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, ConnectionExt as _, KEY_PRESS_EVENT,
    KEY_RELEASE_EVENT, MOTION_NOTIFY_EVENT,
};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;

use crate::{
    Error, Result, Source, clipboard::Clipboard, connection::Watchdog, display, keys, platform,
};

pub(crate) fn initialize(connection: &RustConnection) -> Result<()> {
    connection
        .xtest_get_version(2, 2)
        .map_err(platform)?
        .reply()
        .map_err(platform)?;
    let xkb = connection
        .xkb_use_extension(1, 0)
        .map_err(platform)?
        .reply()
        .map_err(platform)?;
    if !xkb.supported {
        return Err(Error::Unavailable(
            "XKB keyboard names are unavailable".into(),
        ));
    }
    // A named alphanumeric key confirms that the server exposes physical names.
    keys::resolve(connection, 30)?;
    Ok(())
}

/// One controller connection. Held X keycodes are retained through keyboard
/// remapping so release targets the original press, including on drop.
pub struct InputConnection {
    connection: RustConnection,
    source: Source,
    keys: BTreeMap<u32, u8>,
    buttons: BTreeSet<u8>,
    scroll: (f64, f64),
    source_error: Option<Error>,
    clipboard: Option<Clipboard>,
    watchdog: Watchdog,
}

impl InputConnection {
    pub fn new(source_id: u32) -> Result<Self> {
        let (connection, deadline) = display::connect_with_deadline()?;
        deadline.finish(initialize(&connection))?;
        let source = deadline.finish(display::select(&connection, source_id))?;
        let clipboard = deadline
            .finish(Clipboard::new(&connection, source.root))
            .ok();
        drop(deadline);
        let watchdog = Watchdog::new(connection.stream())?;
        Ok(Self {
            watchdog,
            connection,
            source,
            keys: BTreeMap::new(),
            buttons: BTreeSet::new(),
            scroll: (0.0, 0.0),
            source_error: None,
            clipboard,
        })
    }

    fn check_source(&mut self) -> Result<()> {
        if let Some(error) = &self.source_error {
            return Err(error.clone());
        }
        display::check_changes(&self.connection, &self.source).inspect_err(|error| {
            self.source_error = Some(error.clone());
            let _ = self.release_all_inner();
        })
    }

    pub fn move_pointer(&mut self, x: f64, y: f64) -> Result<()> {
        let deadline = self.watchdog.operation()?;
        deadline.finish(self.move_pointer_inner(x, y))
    }

    fn move_pointer_inner(&mut self, x: f64, y: f64) -> Result<()> {
        self.check_source()?;
        let (x, y) = coordinates(&self.source, x, y)?;
        self.connection
            .xtest_fake_input(MOTION_NOTIFY_EVENT, 0, 0, self.source.root, x, y, 0)
            .map_err(platform)?
            .check()
            .map_err(platform)
    }

    /// Linux evdev button code (BTN_LEFT = 272).
    pub fn button(&mut self, code: u32, pressed: bool) -> Result<()> {
        let deadline = self.watchdog.operation()?;
        deadline.finish(self.button_inner(code, pressed))
    }

    fn button_inner(&mut self, code: u32, pressed: bool) -> Result<()> {
        let button = match code {
            0x110 => 1,
            0x112 => 2,
            0x111 => 3,
            0x113 => 8,
            0x114 => 9,
            _ => return Err(Error::InvalidInput("unknown mouse button")),
        };
        if pressed {
            self.check_source()?;
        } else if !self.buttons.contains(&button) {
            return Ok(());
        }
        self.fake(
            if pressed {
                BUTTON_PRESS_EVENT
            } else {
                BUTTON_RELEASE_EVENT
            },
            button,
        )?;
        if pressed {
            self.buttons.insert(button);
        } else {
            self.buttons.remove(&button);
        }
        Ok(())
    }

    /// Physical evdev code, translated using the current XKB key names.
    pub fn key(&mut self, code: u32, pressed: bool) -> Result<()> {
        let deadline = self.watchdog.operation()?;
        deadline.finish(self.key_inner(code, pressed))
    }

    /// Inject layout-independent Unicode text using the server's active keymap
    /// (with temporary unused-keycode binding for symbols outside the active layout).
    pub fn text(&mut self, text: &str) -> Result<()> {
        let deadline = self.watchdog.operation()?;
        deadline.finish(self.text_inner(text))
    }

    fn text_inner(&mut self, text: &str) -> Result<()> {
        self.check_source()?;
        let setup = self.connection.setup();
        let min_keycode = setup.min_keycode;
        let max_keycode = setup.max_keycode;
        let count = max_keycode.saturating_sub(min_keycode).saturating_add(1);
        let mapping = self
            .connection
            .get_keyboard_mapping(min_keycode, count)
            .map_err(platform)?
            .reply()
            .map_err(platform)?;
        let kpk = usize::from(mapping.keysyms_per_keycode);
        let mod_map = self
            .connection
            .get_modifier_mapping()
            .map_err(platform)?
            .reply()
            .map_err(platform)?;
        let kpm = usize::from(mod_map.keycodes_per_modifier());
        let shift_keycode = mod_map
            .keycodes
            .get(..kpm)
            .and_then(|slice| slice.iter().copied().find(|&kc| kc != 0))
            .or_else(|| keys::resolve(&self.connection, 42).ok());
        // ISO_Level3_Shift (0xfe03) or Mode_switch (0xff7e) for AltGr levels.
        let altgr_keycode = lookup_keysym_in_mapping(min_keycode, kpk, &mapping.keysyms, 0xfe03)
            .or_else(|| lookup_keysym_in_mapping(min_keycode, kpk, &mapping.keysyms, 0xff7e))
            .map(|(kc, _)| kc)
            .or_else(|| keys::resolve(&self.connection, 100).ok());
        let unused_keycode = find_unused_keycode(min_keycode, kpk, &mapping.keysyms);

        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\r' && chars.peek() == Some(&'\n') {
                continue;
            }
            match ch {
                '\n' | '\r' => {
                    if let Ok(kc) = keys::resolve(&self.connection, 28) {
                        self.tap_keycode(kc)?;
                    }
                }
                '\t' => {
                    if let Ok(kc) = keys::resolve(&self.connection, 15) {
                        self.tap_keycode(kc)?;
                    }
                }
                _ => {
                    let Some(keysym) = unicode_to_keysym(ch) else {
                        continue;
                    };
                    if let Some((kc, level)) =
                        lookup_keysym_in_mapping(min_keycode, kpk, &mapping.keysyms, keysym)
                    {
                        let need_shift = (level & 1) != 0;
                        let need_altgr = (level & 2) != 0;
                        if (!need_shift || shift_keycode.is_some())
                            && (!need_altgr || altgr_keycode.is_some())
                        {
                            if need_altgr && let Some(altgr) = altgr_keycode {
                                self.fake(KEY_PRESS_EVENT, altgr)?;
                            }
                            if need_shift && let Some(shift) = shift_keycode {
                                self.fake(KEY_PRESS_EVENT, shift)?;
                            }
                            let tap = self.tap_keycode(kc);
                            if need_shift && let Some(shift) = shift_keycode {
                                let _ = self.fake(KEY_RELEASE_EVENT, shift);
                            }
                            if need_altgr && let Some(altgr) = altgr_keycode {
                                let _ = self.fake(KEY_RELEASE_EVENT, altgr);
                            }
                            tap?;
                            continue;
                        }
                    }
                    if let Some(temp_kc) = unused_keycode {
                        self.connection
                            .change_keyboard_mapping(1, temp_kc, 1, &[keysym])
                            .map_err(platform)?
                            .check()
                            .map_err(platform)?;
                        let _ = self
                            .connection
                            .get_input_focus()
                            .map_err(platform)?
                            .reply()
                            .map_err(platform)?;
                        let tap = self.tap_keycode(temp_kc);
                        let _ = self
                            .connection
                            .get_input_focus()
                            .map_err(platform)
                            .and_then(|c| c.reply().map_err(platform));
                        let _ = self
                            .connection
                            .change_keyboard_mapping(1, temp_kc, 1, &[0])
                            .map_err(platform)
                            .and_then(|c| c.check().map_err(platform));
                        tap?;
                    }
                }
            }
        }
        Ok(())
    }

    fn tap_keycode(&self, keycode: u8) -> Result<()> {
        self.fake(KEY_PRESS_EVENT, keycode)?;
        self.fake(KEY_RELEASE_EVENT, keycode)
    }

    fn key_inner(&mut self, code: u32, pressed: bool) -> Result<()> {
        if pressed {
            self.check_source()?;
        } else if !self.keys.contains_key(&code) {
            return Ok(());
        }
        let keycode = match self.keys.get(&code) {
            Some(&keycode) => keycode,
            None => keys::resolve(&self.connection, code)?,
        };
        self.fake(
            if pressed {
                KEY_PRESS_EVENT
            } else {
                KEY_RELEASE_EVENT
            },
            keycode,
        )?;
        if pressed {
            self.keys.insert(code, keycode);
        } else {
            self.keys.remove(&code);
        }
        Ok(())
    }

    /// XTEST represents wheel ticks as buttons. Accumulate browser pixel deltas
    /// so touchpad sub-tick movement is preserved; positive means right/down.
    pub fn wheel(&mut self, dx: f64, dy: f64) -> Result<()> {
        let deadline = self.watchdog.operation()?;
        deadline.finish(self.wheel_inner(dx, dy))
    }

    fn wheel_inner(&mut self, dx: f64, dy: f64) -> Result<()> {
        self.check_source()?;
        let horizontal = scroll_ticks(&mut self.scroll.0, dx)?;
        let vertical = scroll_ticks(&mut self.scroll.1, dy)?;
        for (ticks, negative, positive) in [(horizontal, 6, 7), (vertical, 4, 5)] {
            let button = if ticks < 0 { negative } else { positive };
            for _ in 0..ticks.unsigned_abs() {
                self.fake(BUTTON_PRESS_EVENT, button)?;
                self.fake(BUTTON_RELEASE_EVENT, button)?;
            }
        }
        Ok(())
    }

    pub fn release_all(&mut self) -> Result<()> {
        let deadline = self.watchdog.operation()?;
        deadline.finish(self.release_all_inner())
    }

    pub fn set_clipboard(&mut self, text: &str) -> Result<()> {
        let deadline = self.watchdog.operation()?;
        deadline.finish(self.set_clipboard_inner(text))
    }

    fn set_clipboard_inner(&mut self, text: &str) -> Result<()> {
        self.check_source()?;
        let Some(clipboard) = &mut self.clipboard else {
            return Ok(());
        };
        clipboard.set_text(&self.connection, text)
    }

    pub fn poll_clipboard(&mut self) -> Result<Option<String>> {
        let deadline = self.watchdog.operation()?;
        deadline.finish(self.poll_clipboard_inner())
    }

    fn poll_clipboard_inner(&mut self) -> Result<Option<String>> {
        let Some(clipboard) = &mut self.clipboard else {
            return Ok(None);
        };
        clipboard.poll_text(&self.connection)
    }

    fn release_all_inner(&mut self) -> Result<()> {
        let mut error = None;
        for (code, keycode) in self
            .keys
            .iter()
            .map(|(&code, &keycode)| (code, keycode))
            .collect::<Vec<_>>()
        {
            if let Err(current) = self.fake(KEY_RELEASE_EVENT, keycode) {
                error.get_or_insert(current);
            } else {
                self.keys.remove(&code);
            }
        }
        for button in self.buttons.iter().copied().collect::<Vec<_>>() {
            if let Err(current) = self.fake(BUTTON_RELEASE_EVENT, button) {
                error.get_or_insert(current);
            } else {
                self.buttons.remove(&button);
            }
        }
        self.scroll = (0.0, 0.0);
        error.map_or(Ok(()), Err)
    }

    fn fake(&self, kind: u8, detail: u8) -> Result<()> {
        self.connection
            .xtest_fake_input(kind, detail, 0, 0, 0, 0, 0)
            .map_err(platform)?
            .check()
            .map_err(platform)
    }
}

impl Drop for InputConnection {
    fn drop(&mut self) {
        if let Err(error) = self.release_all() {
            tracing::warn!(%error, "X11 input cleanup failed");
        } else if let Some(clipboard) = &mut self.clipboard {
            clipboard.cleanup(&self.connection);
        }
    }
}

fn coordinates(source: &Source, x: f64, y: f64) -> Result<(i16, i16)> {
    if !x.is_finite() || !y.is_finite() || !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
        return Err(Error::InvalidInput(
            "pointer coordinates must be within 0..1",
        ));
    }
    let x = i32::from(source.x) + (x * f64::from(source.width.saturating_sub(1))).round() as i32;
    let y = i32::from(source.y) + (y * f64::from(source.height.saturating_sub(1))).round() as i32;
    Ok((
        i16::try_from(x)
            .map_err(|_| Error::InvalidInput("pointer coordinate exceeds XTEST range"))?,
        i16::try_from(y)
            .map_err(|_| Error::InvalidInput("pointer coordinate exceeds XTEST range"))?,
    ))
}

fn scroll_ticks(remainder: &mut f64, delta: f64) -> Result<i32> {
    if !delta.is_finite() || delta.abs() > 10_000.0 {
        return Err(Error::InvalidInput("invalid wheel delta"));
    }
    *remainder += delta;
    let ticks = (*remainder / 120.0).trunc() as i32;
    *remainder -= f64::from(ticks) * 120.0;
    Ok(ticks)
}

fn unicode_to_keysym(ch: char) -> Option<u32> {
    let code = u32::from(ch);
    match code {
        0x0020..=0x007e | 0x00a0..=0x00ff => Some(code),
        0x0100..=0x0010_ffff => Some(0x0100_0000 | code),
        _ => None,
    }
}

fn lookup_keysym_in_mapping(
    min_keycode: u8,
    keysyms_per_keycode: usize,
    keysyms: &[u32],
    target: u32,
) -> Option<(u8, u8)> {
    if keysyms_per_keycode == 0 {
        return None;
    }
    let levels = keysyms_per_keycode.min(4);
    for level in 0..levels {
        for (idx, row) in keysyms.chunks_exact(keysyms_per_keycode).enumerate() {
            if row[level] == target
                && let Ok(offset) = u8::try_from(idx)
                && let Some(keycode) = min_keycode.checked_add(offset)
            {
                return Some((keycode, level as u8));
            }
        }
    }
    None
}

fn find_unused_keycode(min_keycode: u8, keysyms_per_keycode: usize, keysyms: &[u32]) -> Option<u8> {
    if keysyms_per_keycode == 0 {
        return None;
    }
    // Prefer higher keycodes first to avoid disturbing standard hardware rows.
    for (idx, row) in keysyms.chunks_exact(keysyms_per_keycode).enumerate().rev() {
        if row.iter().all(|&ks| ks == 0)
            && let Ok(offset) = u8::try_from(idx)
            && let Some(keycode) = min_keycode.checked_add(offset)
        {
            return Some(keycode);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scroll_accumulates_fractional_ticks_and_preserves_direction() {
        let mut remainder = 0.0;
        assert_eq!(scroll_ticks(&mut remainder, 70.0).unwrap(), 0);
        assert_eq!(scroll_ticks(&mut remainder, 70.0).unwrap(), 1);
        assert_eq!(remainder, 20.0);
        assert_eq!(scroll_ticks(&mut remainder, -260.0).unwrap(), -2);
        assert_eq!(remainder, 0.0);
        assert!(scroll_ticks(&mut remainder, f64::NAN).is_err());
    }

    #[test]
    fn normalized_pointer_uses_monitor_origin_and_last_pixel() {
        let source = Source {
            id: 1,
            name: "right".into(),
            width: 1920,
            height: 1080,
            refresh_rate_hz: 60.0,
            root: 1,
            x: 1920,
            y: 40,
            root_width: 3840,
            root_height: 1120,
        };
        assert_eq!(coordinates(&source, 0.0, 0.0).unwrap(), (1920, 40));
        assert_eq!(coordinates(&source, 1.0, 1.0).unwrap(), (3839, 1119));
        assert!(coordinates(&source, -0.01, 1.0).is_err());
    }

    #[test]
    fn x11_keysym_lookup_resolves_qwertz_azerty_and_unicode() {
        assert_eq!(unicode_to_keysym('@'), Some(0x0040));
        assert_eq!(unicode_to_keysym('é'), Some(0x00e9));
        assert_eq!(unicode_to_keysym('你'), Some(0x0100_4f60));
        assert_eq!(unicode_to_keysym('\0'), None);

        // Simulated German QWERTZ rows (min_keycode = 24, 4 keysyms/keycode):
        // kc 24 = 'q'/'Q'/'@'/0, kc 29 = 'z'/'Z'/0/0, kc 52 = 'y'/'Y'/0/0, kc 61 = '-'/'_'/0/0
        let mut keysyms = vec![0u32; 40 * 4];
        let set = |ks: &mut [u32], kc: u8, vals: [u32; 4]| {
            let base = usize::from(kc - 24) * 4;
            ks[base..base + 4].copy_from_slice(&vals);
        };
        set(&mut keysyms, 24, [b'q' as u32, b'Q' as u32, b'@' as u32, 0]);
        set(&mut keysyms, 29, [b'z' as u32, b'Z' as u32, 0, 0]);
        set(&mut keysyms, 52, [b'y' as u32, b'Y' as u32, 0, 0]);
        set(&mut keysyms, 61, [b'-' as u32, b'_' as u32, 0, 0]);

        assert_eq!(
            lookup_keysym_in_mapping(24, 4, &keysyms, unicode_to_keysym('@').unwrap()),
            Some((24, 2))
        );
        assert_eq!(
            lookup_keysym_in_mapping(24, 4, &keysyms, unicode_to_keysym('z').unwrap()),
            Some((29, 0))
        );
        assert_eq!(
            lookup_keysym_in_mapping(24, 4, &keysyms, unicode_to_keysym('y').unwrap()),
            Some((52, 0))
        );
        assert_eq!(
            lookup_keysym_in_mapping(24, 4, &keysyms, unicode_to_keysym('-').unwrap()),
            Some((61, 0))
        );
        assert_eq!(
            lookup_keysym_in_mapping(24, 4, &keysyms, unicode_to_keysym('你').unwrap()),
            None
        );
        assert_eq!(find_unused_keycode(24, 4, &keysyms), Some(63));
    }
}
