//! Remote input backend based on `zwlr_virtual_pointer_v1` and `zwp_virtual_keyboard_v1`.
//!
//! Fallback input path for standalone ScreenCast/WlrNative sessions on Wayland
//! compositors such as niri that do not implement the `RemoteDesktop` portal / EIS.
use std::{
    collections::HashSet,
    fs::File,
    io::Write,
    os::{fd::AsFd, unix::fs::FileExt},
    time::Instant,
};

use rustix::fs::{MemfdFlags, memfd_create};
use wayland_client::{
    Connection, Dispatch, EventQueue, Proxy, QueueHandle, WEnum, delegate_noop,
    globals::{GlobalListContents, registry_queue_init},
    protocol::{
        wl_keyboard,
        wl_output::WlOutput,
        wl_pointer::{self, AxisSource},
        wl_registry,
        wl_seat::WlSeat,
    },
};
use wayland_protocols::xdg::xdg_output::zv1::client::{
    zxdg_output_manager_v1::ZxdgOutputManagerV1,
    zxdg_output_v1::{self, ZxdgOutputV1},
};
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::{
    zwp_virtual_keyboard_manager_v1::ZwpVirtualKeyboardManagerV1,
    zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1,
};
use wayland_protocols_wlr::virtual_pointer::v1::client::{
    zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1,
    zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1,
};
use xkbcommon::xkb;

use crate::{
    Error, Result, Source,
    input::{Action, resolve_char_in_xkb_keymap},
};

const EXTENT: u32 = 65_535;
const MAX_KEYMAP_BYTES: u32 = 4 * 1024 * 1024;

#[derive(Default)]
struct State {
    outputs: Vec<OutputInfo>,
    keymap: Option<Result<String>>,
}

struct OutputInfo {
    wl_output: WlOutput,
    name: Option<String>,
    logical_position: Option<(i32, i32)>,
    logical_size: Option<(i32, i32)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct OutputGeometry {
    name: Option<String>,
    position: (i32, i32),
    size: (u32, u32),
}

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for State {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}
delegate_noop!(State: ignore WlSeat);
delegate_noop!(State: ignore WlOutput);
delegate_noop!(State: ignore ZxdgOutputManagerV1);
delegate_noop!(State: ignore ZwlrVirtualPointerManagerV1);
delegate_noop!(State: ignore ZwlrVirtualPointerV1);
delegate_noop!(State: ignore ZwpVirtualKeyboardManagerV1);
delegate_noop!(State: ignore ZwpVirtualKeyboardV1);

impl Dispatch<ZxdgOutputV1, usize> for State {
    fn event(
        state: &mut Self,
        _: &ZxdgOutputV1,
        event: zxdg_output_v1::Event,
        index: &usize,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let Some(output) = state.outputs.get_mut(*index) else {
            return;
        };
        match event {
            zxdg_output_v1::Event::Name { name } => output.name = Some(name),
            zxdg_output_v1::Event::LogicalPosition { x, y } => {
                output.logical_position = Some((x, y));
            }
            zxdg_output_v1::Event::LogicalSize { width, height } => {
                output.logical_size = Some((width, height));
            }
            _ => {}
        }
    }
}

impl Dispatch<wl_keyboard::WlKeyboard, ()> for State {
    fn event(
        state: &mut Self,
        _: &wl_keyboard::WlKeyboard,
        event: wl_keyboard::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_keyboard::Event::Keymap { format, fd, size } = event {
            state.keymap = Some((|| {
                if format != WEnum::Value(wl_keyboard::KeymapFormat::XkbV1)
                    || size > MAX_KEYMAP_BYTES
                {
                    return Err(Error::Input(
                        "unsupported Wayland keymap format or size".into(),
                    ));
                }
                read_keymap(&File::from(fd), size)
            })());
        }
    }
}

struct ActiveController {
    id: u64,
    pointer: ZwlrVirtualPointerV1,
    /// Normalized bounds of this output within the union of all outputs when using the v1 pointer protocol.
    normalized_bounds: (f64, f64, f64, f64),
}

pub struct VirtualInputSetup {
    connection: Connection,
    queue: EventQueue<State>,
    state: State,
    seat: WlSeat,
    pointer_manager: ZwlrVirtualPointerManagerV1,
    outputs: Vec<OutputGeometry>,
    keyboard: ZwpVirtualKeyboardV1,
    xkb_text: String,
}

impl VirtualInputSetup {
    /// Finishes non-`Send` `xkb::State` initialization; call on the runtime thread that owns `Live`.
    pub fn finish(self) -> Result<VirtualInput> {
        let xkb_context = xkb::Context::new(xkb::CONTEXT_NO_FLAGS);
        let xkb_keymap = xkb::Keymap::new_from_string(
            &xkb_context,
            self.xkb_text,
            xkb::KEYMAP_FORMAT_TEXT_V1,
            xkb::COMPILE_NO_FLAGS,
        )
        .ok_or_else(|| Error::Input("compositor returned an invalid XKB keymap".into()))?;
        let xkb_state = xkb::State::new(&xkb_keymap);
        Ok(VirtualInput {
            connection: self.connection,
            queue: self.queue,
            state: self.state,
            seat: self.seat,
            pointer_manager: self.pointer_manager,
            outputs: self.outputs,
            keyboard: self.keyboard,
            xkb_state,
            controller: None,
            held_keys: HashSet::new(),
            held_buttons: HashSet::new(),
            started_at: Instant::now(),
        })
    }
}

pub struct VirtualInput {
    connection: Connection,
    queue: EventQueue<State>,
    state: State,
    seat: WlSeat,
    pointer_manager: ZwlrVirtualPointerManagerV1,
    outputs: Vec<OutputGeometry>,
    keyboard: ZwpVirtualKeyboardV1,
    xkb_state: xkb::State,
    controller: Option<ActiveController>,
    held_keys: HashSet<u32>,
    held_buttons: HashSet<u32>,
    started_at: Instant,
}

impl VirtualInput {
    /// Performs the Wayland roundtrip and uploads the keymap on a blocking thread, returning `Send` setup state.
    pub fn prepare() -> Result<VirtualInputSetup> {
        let connection = Connection::connect_to_env().map_err(input_error)?;
        let (globals, mut queue) =
            registry_queue_init::<State>(&connection).map_err(input_error)?;
        let qh = queue.handle();
        let seat: WlSeat = globals.bind(&qh, 1..=9, ()).map_err(input_error)?;
        let pointer_manager: ZwlrVirtualPointerManagerV1 =
            globals.bind(&qh, 1..=2, ()).map_err(input_error)?;
        let keyboard_manager: ZwpVirtualKeyboardManagerV1 =
            globals.bind(&qh, 1..=1, ()).map_err(input_error)?;
        let output_manager: ZxdgOutputManagerV1 =
            globals.bind(&qh, 1..=3, ()).map_err(input_error)?;

        let mut state = State::default();
        for global in globals
            .contents()
            .clone_list()
            .into_iter()
            .filter(|global| global.interface == "wl_output")
        {
            state.outputs.push(OutputInfo {
                wl_output: globals.registry().bind::<WlOutput, _, _>(
                    global.name,
                    global.version.min(4),
                    &qh,
                    (),
                ),
                name: None,
                logical_position: None,
                logical_size: None,
            });
        }
        if state.outputs.is_empty() {
            return Err(Error::Input(
                "Wayland compositor advertised no outputs".into(),
            ));
        }

        let xdg_outputs: Vec<_> = state
            .outputs
            .iter()
            .enumerate()
            .map(|(index, output)| output_manager.get_xdg_output(&output.wl_output, &qh, index))
            .collect();
        let wl_keyboard = seat.get_keyboard(&qh, ());
        queue.roundtrip(&mut state).map_err(input_error)?;
        for xdg_output in xdg_outputs {
            xdg_output.destroy();
        }
        if wl_keyboard.version() >= 3 {
            wl_keyboard.release();
        }

        let mut outputs = Vec::with_capacity(state.outputs.len());
        for output in &state.outputs {
            let (x, y) = output
                .logical_position
                .ok_or_else(|| Error::Input("Wayland output is missing logical position".into()))?;
            let (width, height) = output
                .logical_size
                .ok_or_else(|| Error::Input("Wayland output is missing logical size".into()))?;
            let (Ok(width), Ok(height)) = (u32::try_from(width), u32::try_from(height)) else {
                return Err(Error::Input(
                    "Wayland output has invalid logical size".into(),
                ));
            };
            if width == 0 || height == 0 {
                return Err(Error::Input("Wayland output has zero logical size".into()));
            }
            outputs.push(OutputGeometry {
                name: output.name.clone(),
                position: (x, y),
                size: (width, height),
            });
        }

        let xkb_text = state
            .keymap
            .take()
            .ok_or_else(|| Error::Input("compositor did not provide an XKB keymap".into()))??;

        let keyboard = keyboard_manager.create_virtual_keyboard(&seat, &qh, ());
        // Compositor-side xkbcommon expects a NUL-terminated keymap with the NUL included in `size`.
        let mut bytes = xkb_text.as_bytes().to_vec();
        bytes.push(0);
        let fd = memfd_create(c"deskfleet-vk", MemfdFlags::CLOEXEC).map_err(input_error)?;
        let mut file = File::from(fd);
        file.write_all(&bytes).map_err(input_error)?;
        let size = u32::try_from(bytes.len())
            .map_err(|_| Error::Input("XKB keymap is larger than u32::MAX".into()))?;
        keyboard.keymap(wl_keyboard::KeymapFormat::XkbV1 as u32, file.as_fd(), size);
        queue.roundtrip(&mut state).map_err(input_error)?;

        Ok(VirtualInputSetup {
            connection,
            queue,
            state,
            seat,
            pointer_manager,
            outputs,
            keyboard,
            xkb_text,
        })
    }

    pub(crate) fn controls(&self, source: &Source) -> bool {
        match_output(source, &self.outputs).is_ok()
    }

    pub fn attach(&mut self, id: u64, source: Source) -> Result<()> {
        if self.controller.is_some() {
            return Err(Error::Busy);
        }
        let index = match_output(&source, &self.outputs).map_err(|error| match error {
            MatchError::Missing => missing_output(),
            MatchError::Ambiguous => {
                Error::Input("the compositor provided ambiguous monitor mappings".into())
            }
        })?;
        let qh = self.queue.handle();
        let (pointer, normalized_bounds) = if self.pointer_manager.version() >= 2 {
            let output = &self.state.outputs[index].wl_output;
            (
                self.pointer_manager.create_virtual_pointer_with_output(
                    Some(&self.seat),
                    Some(output),
                    &qh,
                    (),
                ),
                (0.0, 0.0, 1.0, 1.0),
            )
        } else {
            let bounds =
                normalized_rect_in_union(&self.outputs, index).ok_or_else(missing_output)?;
            (
                self.pointer_manager
                    .create_virtual_pointer(Some(&self.seat), &qh, ()),
                bounds,
            )
        };
        self.controller = Some(ActiveController {
            id,
            pointer,
            normalized_bounds,
        });
        self.flush()
    }

    pub fn detach(&mut self) -> Result<()> {
        let Some(controller) = self.controller.take() else {
            return Ok(());
        };
        self.release_with_pointer(&controller.pointer);
        controller.pointer.destroy();
        self.flush()
    }

    pub fn detach_controller(&mut self, id: u64) -> Result<()> {
        if self
            .controller
            .as_ref()
            .is_some_and(|current| current.id == id)
        {
            self.detach()?;
        }
        Ok(())
    }

    pub fn action(&mut self, id: u64, action: Action) -> Result<()> {
        let Some(controller) = self.controller.as_ref() else {
            return if matches!(
                action,
                Action::Release
                    | Action::Button { pressed: false, .. }
                    | Action::Key { pressed: false, .. }
            ) {
                Ok(())
            } else {
                Err(Error::PermissionDenied)
            };
        };
        if controller.id != id {
            return Err(Error::StaleSource);
        }
        let time = self.time_ms();
        match action {
            Action::Move { x, y } => {
                let (px, py) = map_normalized(controller.normalized_bounds, x, y)?;
                controller
                    .pointer
                    .motion_absolute(time, px, py, EXTENT, EXTENT);
                controller.pointer.frame();
            }
            Action::Button { code, pressed } => {
                if !(0x110..=0x117).contains(&code) {
                    return Err(Error::InvalidInput("unsupported evdev pointer button"));
                }
                let changed = if pressed {
                    self.held_buttons.insert(code)
                } else {
                    self.held_buttons.remove(&code)
                };
                if !changed {
                    return Ok(());
                }
                controller.pointer.button(
                    time,
                    code,
                    if pressed {
                        wl_pointer::ButtonState::Pressed
                    } else {
                        wl_pointer::ButtonState::Released
                    },
                );
                controller.pointer.frame();
            }
            Action::Key { code, pressed } => {
                if code == 0 || code > 0x2ff {
                    return Err(Error::InvalidInput("invalid evdev key code"));
                }
                let changed = if pressed {
                    self.held_keys.insert(code)
                } else {
                    self.held_keys.remove(&code)
                };
                if !changed {
                    return Ok(());
                }
                self.keyboard.key(time, code, u32::from(pressed));
                // XKB evdev keycodes are offset by +8; modifiers must be synced explicitly or chords are ignored.
                let mods_changed = self.xkb_state.update_key(
                    xkb::Keycode::new(code + 8),
                    if pressed {
                        xkb::KeyDirection::Down
                    } else {
                        xkb::KeyDirection::Up
                    },
                );
                if mods_changed != 0 {
                    self.send_modifiers();
                }
            }
            Action::Text(text) => {
                self.type_text(&text);
            }
            Action::Wheel { dx, dy } => {
                if !dx.is_finite()
                    || !dy.is_finite()
                    || dx.abs() > f32::MAX as f64
                    || dy.abs() > f32::MAX as f64
                {
                    return Err(Error::InvalidInput("scroll deltas must be finite"));
                }
                controller.pointer.axis_source(AxisSource::Wheel);
                if dx != 0.0 {
                    controller
                        .pointer
                        .axis(time, wl_pointer::Axis::HorizontalScroll, dx);
                }
                if dy != 0.0 {
                    controller
                        .pointer
                        .axis(time, wl_pointer::Axis::VerticalScroll, dy);
                }
                controller.pointer.frame();
            }
            Action::Release => {
                let pointer = controller.pointer.clone();
                self.release_with_pointer(&pointer);
            }
        }
        self.flush()
    }

    fn type_text(&mut self, text: &str) {
        let keymap = self.xkb_state.get_keymap().clone();
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\r' && chars.peek() == Some(&'\n') {
                continue;
            }
            match ch {
                '\n' | '\r' => self.tap_virtual_key(28, false, false),
                '\t' => self.tap_virtual_key(15, false, false),
                _ => {
                    if let Some((evdev, shift, altgr)) = resolve_char_in_xkb_keymap(&keymap, 0, ch)
                    {
                        self.tap_virtual_key(evdev, shift, altgr);
                    }
                }
            }
        }
    }

    fn tap_virtual_key(&mut self, code: u32, shift: bool, altgr: bool) {
        let send = |this: &mut Self, key: u32, pressed: bool| {
            let time = this.time_ms();
            this.keyboard.key(time, key, u32::from(pressed));
            let mods_changed = this.xkb_state.update_key(
                xkb::Keycode::new(key + 8),
                if pressed {
                    xkb::KeyDirection::Down
                } else {
                    xkb::KeyDirection::Up
                },
            );
            if mods_changed != 0 {
                this.send_modifiers();
            }
        };
        if altgr {
            send(self, 100, true);
        }
        if shift {
            send(self, 42, true);
        }
        send(self, code, true);
        send(self, code, false);
        if shift {
            send(self, 42, false);
        }
        if altgr {
            send(self, 100, false);
        }
    }

    fn release_with_pointer(&mut self, pointer: &ZwlrVirtualPointerV1) {
        let time = self.time_ms();
        let mut released_button = false;
        for code in self.held_buttons.drain() {
            pointer.button(time, code, wl_pointer::ButtonState::Released);
            released_button = true;
        }
        if released_button {
            pointer.frame();
        }
        let mut mods_changed = 0;
        for code in self.held_keys.drain() {
            self.keyboard.key(time, code, 0);
            mods_changed |= self
                .xkb_state
                .update_key(xkb::Keycode::new(code + 8), xkb::KeyDirection::Up);
        }
        if mods_changed != 0 {
            self.send_modifiers();
        }
    }

    fn send_modifiers(&self) {
        self.keyboard.modifiers(
            self.xkb_state.serialize_mods(xkb::STATE_MODS_DEPRESSED),
            self.xkb_state.serialize_mods(xkb::STATE_MODS_LATCHED),
            self.xkb_state.serialize_mods(xkb::STATE_MODS_LOCKED),
            self.xkb_state.serialize_layout(xkb::STATE_LAYOUT_EFFECTIVE),
        );
    }

    #[allow(clippy::cast_possible_truncation)]
    fn time_ms(&self) -> u32 {
        self.started_at.elapsed().as_millis() as u32
    }

    fn flush(&self) -> Result<()> {
        self.connection.flush().map_err(input_error)
    }
}

impl Drop for VirtualInput {
    fn drop(&mut self) {
        if let Some(controller) = self.controller.take() {
            self.release_with_pointer(&controller.pointer);
            controller.pointer.destroy();
        }
        self.keyboard.destroy();
        let _ = self.connection.flush();
    }
}

fn read_keymap(file: &File, size: u32) -> Result<String> {
    let mut bytes = vec![0; size as usize];
    file.read_exact_at(&mut bytes, 0).map_err(input_error)?;
    let text = String::from_utf8(bytes).map_err(input_error)?;
    Ok(text.trim_end_matches('\0').to_owned())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MatchError {
    Missing,
    Ambiguous,
}

fn unique_match(
    mut iter: impl Iterator<Item = usize>,
) -> std::result::Result<Option<usize>, MatchError> {
    let Some(first) = iter.next() else {
        return Ok(None);
    };
    if iter.next().is_some() {
        Err(MatchError::Ambiguous)
    } else {
        Ok(Some(first))
    }
}

fn match_output(
    source: &Source,
    outputs: &[OutputGeometry],
) -> std::result::Result<usize, MatchError> {
    if outputs.is_empty() {
        return Err(MatchError::Missing);
    }
    if let Some(position) = source.position
        && source.width > 0
        && source.height > 0
    {
        if let Some(index) = unique_match(outputs.iter().enumerate().filter_map(|(i, output)| {
            (output.position == position && output.size == (source.width, source.height))
                .then_some(i)
        }))? {
            return Ok(index);
        }
        // niri ScreenCast sizes (e.g. 5120x2160@1.35 -> 3793x1600) can differ from xdg-output (3792x1600)
        // by 1px due to fractional-scale rounding; try exact match before allowing ±1px tolerance.
        if let Some(index) = unique_match(outputs.iter().enumerate().filter_map(|(i, output)| {
            let dw = output.size.0.abs_diff(source.width);
            let dh = output.size.1.abs_diff(source.height);
            (output.position == position && dw <= 1 && dh <= 1).then_some(i)
        }))? {
            return Ok(index);
        }
    }
    if let Some(name) = source.name.as_deref()
        && let Some(index) = unique_match(outputs.iter().enumerate().filter_map(|(i, output)| {
            let output_name = output.name.as_deref()?;
            (name == output_name || name.ends_with(&format!("({output_name})"))).then_some(i)
        }))?
    {
        return Ok(index);
    }
    if source.position.is_none() && outputs.len() == 1 {
        return Ok(0);
    }
    Err(MatchError::Missing)
}

fn normalized_rect_in_union(
    outputs: &[OutputGeometry],
    index: usize,
) -> Option<(f64, f64, f64, f64)> {
    let first = outputs.first()?;
    let target = outputs.get(index)?;
    let mut min_x = f64::from(first.position.0);
    let mut min_y = f64::from(first.position.1);
    let mut max_x = min_x + f64::from(first.size.0);
    let mut max_y = min_y + f64::from(first.size.1);
    for output in &outputs[1..] {
        let ox = f64::from(output.position.0);
        let oy = f64::from(output.position.1);
        min_x = min_x.min(ox);
        min_y = min_y.min(oy);
        max_x = max_x.max(ox + f64::from(output.size.0));
        max_y = max_y.max(oy + f64::from(output.size.1));
    }
    let total_w = max_x - min_x;
    let total_h = max_y - min_y;
    if total_w <= 0.0 || total_h <= 0.0 {
        return None;
    }
    Some((
        (f64::from(target.position.0) - min_x) / total_w,
        (f64::from(target.position.1) - min_y) / total_h,
        f64::from(target.size.0) / total_w,
        f64::from(target.size.1) / total_h,
    ))
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn map_normalized(bounds: (f64, f64, f64, f64), x: f64, y: f64) -> Result<(u32, u32)> {
    if !x.is_finite() || !y.is_finite() || !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
        return Err(Error::InvalidInput(
            "pointer coordinates must be normalized",
        ));
    }
    let gx = (bounds.0 + x * bounds.2).clamp(0.0, 1.0);
    let gy = (bounds.1 + y * bounds.3).clamp(0.0, 1.0);
    Ok((
        (gx * f64::from(EXTENT)).round() as u32,
        (gy * f64::from(EXTENT)).round() as u32,
    ))
}

fn missing_output() -> Error {
    Error::Input("the compositor has no matching output for this monitor".into())
}

fn input_error(error: impl std::fmt::Display) -> Error {
    Error::Input(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(name: Option<&str>, position: Option<(i32, i32)>, size: (u32, u32)) -> Source {
        Source {
            id: 1,
            display_number: 1,
            name: name.map(str::to_owned),
            width: size.0,
            height: size.1,
            node_id: 1,
            pipewire_serial: None,
            mapping_id: None,
            position,
        }
    }

    #[test]
    fn matches_niri_output_with_one_pixel_fractional_scale_rounding() {
        let outputs = [
            OutputGeometry {
                name: Some("DP-3".into()),
                position: (0, 0),
                size: (1000, 1600),
            },
            OutputGeometry {
                name: Some("DP-1".into()),
                position: (1000, 0),
                size: (3792, 1600),
            },
        ];
        // niri Mutter/ScreenCast reports 3793x1600 while xdg-output reports 3792x1600.
        assert_eq!(
            match_output(&source(None, Some((1000, 0)), (3793, 1600)), &outputs),
            Ok(1)
        );
        assert_eq!(
            match_output(&source(None, Some((0, 0)), (1000, 1600)), &outputs),
            Ok(0)
        );
        assert_eq!(
            match_output(&source(Some("CS40X (DP-1)"), None, (3793, 1600)), &outputs),
            Ok(1)
        );
        assert_eq!(
            match_output(&source(None, Some((0, 0)), (1920, 1080)), &outputs),
            Err(MatchError::Missing)
        );
    }

    #[test]
    fn rejects_ambiguous_outputs() {
        let outputs = [
            OutputGeometry {
                name: Some("DP-1".into()),
                position: (0, 0),
                size: (1920, 1080),
            },
            OutputGeometry {
                name: Some("DP-2".into()),
                position: (0, 0),
                size: (1920, 1080),
            },
        ];
        assert_eq!(
            match_output(&source(None, Some((0, 0)), (1920, 1080)), &outputs),
            Err(MatchError::Ambiguous)
        );
        assert_eq!(
            match_output(&source(None, None, (1920, 1080)), &outputs),
            Err(MatchError::Missing)
        );
    }

    #[test]
    fn maps_normalized_coordinates_and_rejects_invalid_values() {
        assert_eq!(
            map_normalized((0.0, 0.0, 1.0, 1.0), 0.0, 0.0).unwrap(),
            (0, 0)
        );
        assert_eq!(
            map_normalized((0.0, 0.0, 1.0, 1.0), 1.0, 1.0).unwrap(),
            (EXTENT, EXTENT)
        );
        assert_eq!(
            map_normalized((0.5, 0.0, 0.5, 1.0), 0.0, 0.5).unwrap(),
            (32_768, 32_768)
        );
        assert!(map_normalized((0.0, 0.0, 1.0, 1.0), f64::NAN, 0.0).is_err());
        assert!(map_normalized((0.0, 0.0, 1.0, 1.0), 1.1, 0.0).is_err());
        assert!(map_normalized((0.0, 0.0, 1.0, 1.0), -0.1, 0.0).is_err());
    }
}
