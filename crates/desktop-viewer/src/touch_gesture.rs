//! Shared multi-touch gesture recognizer for mobile native viewers (iOS, Android, OHOS).
//!
//! Translates raw active touch snapshots (in surface pixels) into remote pointer/wheel
//! events (`TouchInput` kinds) and local viewport zoom/pan actions:
//! - 1 finger: tap -> click, long press (500ms) -> right-click, drag -> direct drag
//!   or trackpad move, double-tap-and-hold (trackpad) -> drag. View-only zoomed
//!   drags pan the local viewport.
//! - 2 fingers: automatically classifies parallel slide (remote mouse wheel) vs pinch
//!   (local zoom), locking the decision for the remainder of the gesture.
//! - 3+ fingers: pans the zoomed local viewport without sending remote input.

#![cfg_attr(
    not(any(target_os = "android", target_os = "ios", target_env = "ohos")),
    allow(dead_code)
)]

use std::time::{Duration, Instant};

/// Bit flags packed into the FFI touch-frame call from the mobile host UI.
pub(crate) const FLAG_RELATIVE: u32 = 1 << 0;
pub(crate) const FLAG_REVERSE_SCROLL: u32 = 1 << 1;
pub(crate) const FLAG_PINCH_ZOOM: u32 = 1 << 2;
pub(crate) const FLAG_DRAG_LOCKED: u32 = 1 << 3;

const TAP_SLOP_PT: f64 = 6.0;
const DOUBLE_TAP_SLOP_PT: f64 = 30.0;
const DOUBLE_TAP_WINDOW: Duration = Duration::from_millis(350);
const LONG_PRESS_DURATION: Duration = Duration::from_millis(500);
const SCROLL_SLOP_PT: f64 = 12.0;
const PINCH_SLOP_PT: f64 = 18.0;
const PINCH_RATIO_THRESHOLD: f64 = 0.14;
const AMBIGUOUS_DECISION_PT: f64 = 28.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct TouchContact {
    pub(crate) id: i64,
    pub(crate) x: f64,
    pub(crate) y: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct TouchConfig {
    pub(crate) relative: bool,
    pub(crate) reverse_scroll: bool,
    pub(crate) pinch_zoom: bool,
    pub(crate) drag_locked: bool,
}

/// One atomic multi-touch frame for [`TouchGesture::update`].
#[derive(Clone, Copy, Debug)]
pub(crate) struct TouchFrame<'a> {
    pub(crate) contacts: &'a [TouchContact],
    pub(crate) cancelled: bool,
    pub(crate) density: f64,
    pub(crate) config: TouchConfig,
    pub(crate) control: bool,
    pub(crate) zoomed: bool,
    pub(crate) now: Instant,
}

impl TouchConfig {
    #[must_use]
    pub(crate) fn from_flags(flags: u32) -> Self {
        Self {
            relative: flags & FLAG_RELATIVE != 0,
            reverse_scroll: flags & FLAG_REVERSE_SCROLL != 0,
            pinch_zoom: flags & FLAG_PINCH_ZOOM != 0,
            drag_locked: flags & FLAG_DRAG_LOCKED != 0,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum GestureAction {
    /// Remote input action routed through `TouchInput::events(kind, pos, delta, viewport)`.
    Input {
        kind: i32,
        pos: (f64, f64),
        delta: (f64, f64),
    },
    /// Right-click triggered by long press; host may sync local pasteboard before paste.
    RightClick { kind: i32, pos: (f64, f64) },
    /// Local presentation pinch step (focal point in surface px, incremental scale ratio).
    Pinch { focal: (f64, f64), ratio: f64 },
    /// Local presentation pinch ended.
    PinchEnd,
    /// Local presentation pan step (delta in surface px) for 3-finger zoomed viewport drag.
    Pan { delta: (f64, f64) },
}

#[derive(Clone, Copy, Debug)]
struct LastTap {
    x: f64,
    y: f64,
    at: Instant,
}

#[derive(Clone, Copy, Debug)]
enum Phase {
    Idle,
    /// Single finger down while input control is disabled; still allows a 2nd/3rd
    /// finger to join for local pinch zoom or 3-finger viewport pan.
    ViewOnlySingle,
    /// View-only one-finger drag pans a zoomed viewport without remote input.
    ViewOnlyPan {
        last: (f64, f64),
    },
    SinglePending {
        id: i64,
        start: (f64, f64),
        since: Instant,
        relative: bool,
    },
    SingleDirectDrag {
        id: i64,
        last: (f64, f64),
    },
    SingleRelativeMove {
        id: i64,
        last: (f64, f64),
        dragging: bool,
    },
    TwoPending {
        ids: (i64, i64),
        start: ((f64, f64), (f64, f64)),
        start_center: (f64, f64),
        start_span: f64,
    },
    TwoScroll {
        prev_center: (f64, f64),
    },
    TwoPinch {
        prev_span: f64,
    },
    ThreePan {
        prev_center: (f64, f64),
    },
    /// Gesture completed or suppressed (e.g., after long-press or lifting a finger from scroll/pinch/pan).
    /// Stays consumed until all fingers lift so releasing one finger never turns into a drag or tap.
    Consumed,
}

pub(crate) struct TouchGesture {
    phase: Phase,
    last_tap: Option<LastTap>,
}

impl Default for TouchGesture {
    fn default() -> Self {
        Self {
            phase: Phase::Idle,
            last_tap: None,
        }
    }
}

impl TouchGesture {
    /// Next instant when an active single-finger hold turns into a long-press right-click.
    #[must_use]
    pub(crate) fn next_deadline(&self) -> Option<Instant> {
        match self.phase {
            Phase::SinglePending { since, .. } => Some(since + LONG_PRESS_DURATION),
            _ => None,
        }
    }

    /// Fire the pending long-press right-click if its deadline has elapsed.
    pub(crate) fn tick(&mut self, now: Instant, control: bool) -> Vec<GestureAction> {
        let Phase::SinglePending {
            start,
            since,
            relative,
            ..
        } = self.phase
        else {
            return Vec::new();
        };
        if now.saturating_duration_since(since) < LONG_PRESS_DURATION {
            return Vec::new();
        }
        self.phase = Phase::Consumed;
        self.last_tap = None;
        if !control {
            return Vec::new();
        }
        vec![GestureAction::RightClick {
            kind: if relative { 10 } else { 4 },
            pos: start,
        }]
    }

    /// Abort any active touch gesture (e.g. focus loss, mode switch, session reset).
    pub(crate) fn reset(&mut self) -> Vec<GestureAction> {
        let mut actions = Vec::new();
        self.end_active_phase(&mut actions);
        self.phase = Phase::Idle;
        self.last_tap = None;
        actions
    }

    /// Process one atomic snapshot of all currently-down touch contacts.
    pub(crate) fn update(&mut self, frame: TouchFrame<'_>) -> Vec<GestureAction> {
        let TouchFrame {
            contacts,
            cancelled,
            density,
            config,
            control,
            zoomed,
            now,
        } = frame;
        let density = if density.is_finite() && density > 0.0 {
            density
        } else {
            1.0
        };
        let mut actions = Vec::new();

        if cancelled {
            self.end_active_phase(&mut actions);
            self.phase = Phase::Idle;
            self.last_tap = None;
            return actions;
        }

        if contacts.is_empty() {
            match self.phase {
                Phase::SinglePending {
                    start, relative, ..
                } => {
                    if control && !config.drag_locked {
                        actions.push(GestureAction::Input {
                            kind: if relative { 9 } else { 3 },
                            pos: start,
                            delta: (0.0, 0.0),
                        });
                        self.last_tap = Some(LastTap {
                            x: start.0,
                            y: start.1,
                            at: now,
                        });
                    } else {
                        self.last_tap = None;
                    }
                }
                Phase::SingleDirectDrag { last, .. } => {
                    actions.push(GestureAction::Input {
                        kind: 2,
                        pos: last,
                        delta: (0.0, 0.0),
                    });
                    self.last_tap = None;
                }
                Phase::SingleRelativeMove { dragging: true, .. } => {
                    actions.push(GestureAction::Input {
                        kind: 12,
                        pos: (0.0, 0.0),
                        delta: (0.0, 0.0),
                    });
                    self.last_tap = None;
                }
                Phase::TwoPinch { .. } => {
                    actions.push(GestureAction::PinchEnd);
                    self.last_tap = None;
                }
                Phase::Idle
                | Phase::ViewOnlySingle
                | Phase::ViewOnlyPan { .. }
                | Phase::SingleRelativeMove {
                    dragging: false, ..
                }
                | Phase::TwoPending { .. }
                | Phase::TwoScroll { .. }
                | Phase::ThreePan { .. }
                | Phase::Consumed => {
                    if !matches!(self.phase, Phase::Idle) {
                        self.last_tap = None;
                    }
                }
            }
            self.phase = Phase::Idle;
            return actions;
        }

        if contacts.len() >= 3 {
            let center = centroid(contacts);
            match self.phase {
                Phase::ThreePan { prev_center } => {
                    let delta = (center.0 - prev_center.0, center.1 - prev_center.1);
                    if delta.0 != 0.0 || delta.1 != 0.0 {
                        actions.push(GestureAction::Pan { delta });
                    }
                    self.phase = Phase::ThreePan {
                        prev_center: center,
                    };
                }
                _ => {
                    self.end_active_phase(&mut actions);
                    self.last_tap = None;
                    self.phase = Phase::ThreePan {
                        prev_center: center,
                    };
                }
            }
            return actions;
        }

        if contacts.len() == 2 {
            let c0 = contacts[0];
            let c1 = contacts[1];
            let center = ((c0.x + c1.x) * 0.5, (c0.y + c1.y) * 0.5);
            let span = distance((c0.x, c0.y), (c1.x, c1.y));
            self.last_tap = None;

            match self.phase {
                Phase::ThreePan { .. } | Phase::Consumed => {
                    // Dropping from 3 fingers to 2 must not trigger scroll or pinch.
                    self.phase = Phase::Consumed;
                }
                Phase::TwoScroll { prev_center } => {
                    if control {
                        emit_scroll(
                            &mut actions,
                            center,
                            prev_center,
                            density,
                            config.relative,
                            config.reverse_scroll,
                        );
                    }
                    self.phase = Phase::TwoScroll {
                        prev_center: center,
                    };
                }
                Phase::TwoPinch { prev_span } => {
                    if config.pinch_zoom && prev_span >= 1.0 && span >= 1.0 {
                        actions.push(GestureAction::Pinch {
                            focal: center,
                            ratio: span / prev_span,
                        });
                    }
                    self.phase = Phase::TwoPinch {
                        prev_span: span.max(1.0),
                    };
                }
                Phase::TwoPending {
                    ids,
                    start,
                    start_center,
                    start_span,
                } => {
                    // Match each finger to its starting position by ID so order changes
                    // in the OS touch array cannot invert finger displacement vectors.
                    let Some((p0, p1)) = match_pair(ids, c0, c1) else {
                        self.phase = start_two_finger(c0, c1, config.pinch_zoom);
                        return actions;
                    };
                    if !config.pinch_zoom {
                        if control {
                            emit_scroll(
                                &mut actions,
                                center,
                                start_center,
                                density,
                                config.relative,
                                config.reverse_scroll,
                            );
                        }
                        self.phase = Phase::TwoScroll {
                            prev_center: center,
                        };
                        return actions;
                    }
                    let v0 = ((p0.0 - start.0.0) / density, (p0.1 - start.0.1) / density);
                    let v1 = ((p1.0 - start.1.0) / density, (p1.1 - start.1.1) / density);
                    let dc = distance(center, start_center) / density;
                    let start_span_pt = start_span / density;
                    let span_pt = span / density;
                    let ds = (span_pt - start_span_pt).abs();
                    let cos_sim = cosine_similarity(v0, v1);
                    let ratio_change = if start_span_pt >= 20.0 {
                        ((span_pt / start_span_pt) - 1.0).abs()
                    } else {
                        0.0
                    };

                    let is_pinch = (ds >= PINCH_SLOP_PT
                        && (ds >= 0.65 * dc || cos_sim.is_some_and(|c| c < 0.25)))
                        || (ratio_change >= PINCH_RATIO_THRESHOLD && ds >= 0.5 * dc);
                    let is_scroll = control
                        && dc >= SCROLL_SLOP_PT
                        && ds < 0.5 * dc
                        && cos_sim.is_none_or(|c| c >= 0.35);

                    if is_pinch {
                        // Anchor Zoom's focal point at start_center before applying the
                        // accumulated ratio so the initial touch midpoint never jumps.
                        if start_span >= 1.0 && span >= 1.0 {
                            actions.push(GestureAction::Pinch {
                                focal: start_center,
                                ratio: 1.0,
                            });
                            actions.push(GestureAction::Pinch {
                                focal: center,
                                ratio: span / start_span,
                            });
                        }
                        self.phase = Phase::TwoPinch {
                            prev_span: span.max(1.0),
                        };
                    } else if is_scroll {
                        emit_scroll(
                            &mut actions,
                            center,
                            start_center,
                            density,
                            config.relative,
                            config.reverse_scroll,
                        );
                        self.phase = Phase::TwoScroll {
                            prev_center: center,
                        };
                    } else if dc >= AMBIGUOUS_DECISION_PT || ds >= AMBIGUOUS_DECISION_PT {
                        // Tie-breaker so a slow/awkward 2-finger motion never stays stuck.
                        if ds >= 0.6 * dc || !control {
                            if start_span >= 1.0 && span >= 1.0 {
                                actions.push(GestureAction::Pinch {
                                    focal: start_center,
                                    ratio: 1.0,
                                });
                                actions.push(GestureAction::Pinch {
                                    focal: center,
                                    ratio: span / start_span,
                                });
                            }
                            self.phase = Phase::TwoPinch {
                                prev_span: span.max(1.0),
                            };
                        } else {
                            emit_scroll(
                                &mut actions,
                                center,
                                start_center,
                                density,
                                config.relative,
                                config.reverse_scroll,
                            );
                            self.phase = Phase::TwoScroll {
                                prev_center: center,
                            };
                        }
                    }
                }
                _ => {
                    self.end_active_phase(&mut actions);
                    self.phase = start_two_finger(c0, c1, config.pinch_zoom);
                }
            }
            return actions;
        }

        // Exactly 1 contact.
        let c = contacts[0];
        let pos = (c.x, c.y);
        match self.phase {
            Phase::Idle => {
                if !control {
                    self.phase = if zoomed {
                        Phase::ViewOnlyPan { last: pos }
                    } else {
                        Phase::ViewOnlySingle
                    };
                    return actions;
                }
                if config.drag_locked {
                    self.last_tap = None;
                    self.phase = Phase::SingleRelativeMove {
                        id: c.id,
                        last: pos,
                        dragging: false,
                    };
                    return actions;
                }
                if config.relative
                    && let Some(tap) = self.last_tap.take()
                    && now.saturating_duration_since(tap.at) < DOUBLE_TAP_WINDOW
                    && distance((tap.x, tap.y), pos) / density < DOUBLE_TAP_SLOP_PT
                {
                    actions.push(GestureAction::Input {
                        kind: 11,
                        pos,
                        delta: (0.0, 0.0),
                    });
                    self.phase = Phase::SingleRelativeMove {
                        id: c.id,
                        last: pos,
                        dragging: true,
                    };
                    return actions;
                }
                self.phase = Phase::SinglePending {
                    id: c.id,
                    start: pos,
                    since: now,
                    relative: config.relative,
                };
            }
            Phase::SinglePending {
                id,
                start,
                since,
                relative,
            } if id == c.id => {
                if !control {
                    self.phase = Phase::Consumed;
                    return actions;
                }
                if distance(start, pos) / density >= TAP_SLOP_PT {
                    self.last_tap = None;
                    if relative {
                        let delta = (pos.0 - start.0, pos.1 - start.1);
                        actions.push(GestureAction::Input {
                            kind: 8,
                            pos: (0.0, 0.0),
                            delta,
                        });
                        self.phase = Phase::SingleRelativeMove {
                            id,
                            last: pos,
                            dragging: false,
                        };
                    } else {
                        actions.push(GestureAction::Input {
                            kind: 1,
                            pos: start,
                            delta: (0.0, 0.0),
                        });
                        actions.push(GestureAction::Input {
                            kind: 0,
                            pos,
                            delta: (0.0, 0.0),
                        });
                        self.phase = Phase::SingleDirectDrag { id, last: pos };
                    }
                } else {
                    self.phase = Phase::SinglePending {
                        id,
                        start,
                        since,
                        relative,
                    };
                }
            }
            Phase::SingleDirectDrag { id, .. } if id == c.id => {
                if control {
                    actions.push(GestureAction::Input {
                        kind: 0,
                        pos,
                        delta: (0.0, 0.0),
                    });
                    self.phase = Phase::SingleDirectDrag { id, last: pos };
                } else {
                    self.end_active_phase(&mut actions);
                    self.phase = Phase::Consumed;
                }
            }
            Phase::SingleRelativeMove { id, last, dragging } if id == c.id => {
                if control {
                    let delta = (pos.0 - last.0, pos.1 - last.1);
                    if delta.0 != 0.0 || delta.1 != 0.0 {
                        actions.push(GestureAction::Input {
                            kind: 8,
                            pos: (0.0, 0.0),
                            delta,
                        });
                    }
                    self.phase = Phase::SingleRelativeMove {
                        id,
                        last: pos,
                        dragging,
                    };
                } else {
                    self.end_active_phase(&mut actions);
                    self.phase = Phase::Consumed;
                }
            }
            Phase::ViewOnlySingle => {}
            Phase::ViewOnlyPan { last } => {
                if zoomed {
                    let delta = (pos.0 - last.0, pos.1 - last.1);
                    if delta.0 != 0.0 || delta.1 != 0.0 {
                        actions.push(GestureAction::Pan { delta });
                    }
                    self.phase = Phase::ViewOnlyPan { last: pos };
                } else {
                    self.phase = Phase::ViewOnlySingle;
                }
            }
            Phase::TwoPinch { .. } => {
                actions.push(GestureAction::PinchEnd);
                self.phase = Phase::Consumed;
            }
            Phase::TwoPending { .. }
            | Phase::TwoScroll { .. }
            | Phase::ThreePan { .. }
            | Phase::Consumed
            | Phase::SinglePending { .. }
            | Phase::SingleDirectDrag { .. }
            | Phase::SingleRelativeMove { .. } => {
                // Lifting one finger from a multi-finger gesture (or unexpected finger ID swap)
                // stays consumed until all contacts lift.
                self.end_active_phase(&mut actions);
                self.phase = Phase::Consumed;
            }
        }
        actions
    }

    fn end_active_phase(&mut self, actions: &mut Vec<GestureAction>) {
        match self.phase {
            Phase::SingleDirectDrag { last, .. } => {
                actions.push(GestureAction::Input {
                    kind: 2,
                    pos: last,
                    delta: (0.0, 0.0),
                });
            }
            Phase::SingleRelativeMove { dragging: true, .. } => {
                actions.push(GestureAction::Input {
                    kind: 12,
                    pos: (0.0, 0.0),
                    delta: (0.0, 0.0),
                });
            }
            Phase::ViewOnlySingle | Phase::ViewOnlyPan { .. } => {}
            Phase::TwoPinch { .. } => {
                actions.push(GestureAction::PinchEnd);
            }
            _ => {}
        }
    }
}

fn start_two_finger(c0: TouchContact, c1: TouchContact, pinch_zoom: bool) -> Phase {
    let center = ((c0.x + c1.x) * 0.5, (c0.y + c1.y) * 0.5);
    if !pinch_zoom {
        return Phase::TwoScroll {
            prev_center: center,
        };
    }
    Phase::TwoPending {
        ids: (c0.id, c1.id),
        start: ((c0.x, c0.y), (c1.x, c1.y)),
        start_center: center,
        start_span: distance((c0.x, c0.y), (c1.x, c1.y)),
    }
}

fn match_pair(
    ids: (i64, i64),
    c0: TouchContact,
    c1: TouchContact,
) -> Option<((f64, f64), (f64, f64))> {
    if c0.id == ids.0 && c1.id == ids.1 {
        Some(((c0.x, c0.y), (c1.x, c1.y)))
    } else if c0.id == ids.1 && c1.id == ids.0 {
        Some(((c1.x, c1.y), (c0.x, c0.y)))
    } else {
        None
    }
}

fn emit_scroll(
    actions: &mut Vec<GestureAction>,
    center: (f64, f64),
    prev_center: (f64, f64),
    density: f64,
    relative: bool,
    reverse_scroll: bool,
) {
    let dx = (center.0 - prev_center.0) / density;
    let dy = (center.1 - prev_center.1) / density;
    if dx == 0.0 && dy == 0.0 {
        return;
    }
    let direction = if reverse_scroll { 1.0 } else { -1.0 };
    actions.push(GestureAction::Input {
        kind: if relative { 13 } else { 5 },
        pos: center,
        delta: (dx * direction, dy * direction),
    });
}

fn distance(a: (f64, f64), b: (f64, f64)) -> f64 {
    (a.0 - b.0).hypot(a.1 - b.1)
}

fn centroid(contacts: &[TouchContact]) -> (f64, f64) {
    let n = contacts.len() as f64;
    let (sx, sy) = contacts
        .iter()
        .fold((0.0, 0.0), |acc, c| (acc.0 + c.x, acc.1 + c.y));
    (sx / n, sy / n)
}

fn cosine_similarity(a: (f64, f64), b: (f64, f64)) -> Option<f64> {
    let ma = a.0.hypot(a.1);
    let mb = b.0.hypot(b.1);
    if ma < 3.0 || mb < 3.0 {
        return None;
    }
    Some(((a.0 * b.0 + a.1 * b.1) / (ma * mb)).clamp(-1.0, 1.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pt(id: i64, x: f64, y: f64) -> TouchContact {
        TouchContact { id, x, y }
    }

    fn default_cfg() -> TouchConfig {
        TouchConfig {
            relative: false,
            reverse_scroll: false,
            pinch_zoom: true,
            drag_locked: false,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn upd(
        g: &mut TouchGesture,
        contacts: &[TouchContact],
        cancelled: bool,
        density: f64,
        config: TouchConfig,
        control: bool,
        zoomed: bool,
        now: Instant,
    ) -> Vec<GestureAction> {
        g.update(TouchFrame {
            contacts,
            cancelled,
            density,
            config,
            control,
            zoomed,
            now,
        })
    }

    #[test]
    fn two_finger_parallel_slide_locks_to_scroll_even_with_pinch_zoom_enabled() {
        let mut g = TouchGesture::default();
        let t0 = Instant::now();
        let cfg = default_cfg();
        // Retina 3x display: 2 fingers slide down 20pt (60px) while drifting 4pt (12px) apart.
        assert!(
            upd(
                &mut g,
                &[pt(1, 300., 300.), pt(2, 450., 300.)],
                false,
                3.0,
                cfg,
                true,
                false,
                t0
            )
            .is_empty()
        );
        let actions = upd(
            &mut g,
            &[pt(1, 300., 360.), pt(2, 462., 360.)],
            false,
            3.0,
            cfg,
            true,
            false,
            t0 + Duration::from_millis(16),
        );
        assert_eq!(
            actions,
            vec![GestureAction::Input {
                kind: 5,
                pos: (381., 360.),
                // Logical points (divided by density=3.0), negated for natural scroll.
                delta: (-2., -20.),
            }]
        );

        // Once locked to scroll, even a larger finger-span drift keeps scrolling without pinching.
        let more = upd(
            &mut g,
            &[pt(1, 270., 420.), pt(2, 510., 420.)],
            false,
            3.0,
            cfg,
            true,
            false,
            t0 + Duration::from_millis(32),
        );
        assert!(
            more.iter()
                .all(|a| matches!(a, GestureAction::Input { kind: 5, .. }))
        );

        // Lifting one finger must NOT become a drag or click.
        assert!(
            upd(
                &mut g,
                &[pt(1, 270., 420.)],
                false,
                3.0,
                cfg,
                true,
                false,
                t0 + Duration::from_millis(48)
            )
            .is_empty()
        );
        assert!(
            upd(
                &mut g,
                &[],
                false,
                3.0,
                cfg,
                true,
                false,
                t0 + Duration::from_millis(64)
            )
            .is_empty()
        );
    }

    #[test]
    fn two_finger_spread_locks_to_pinch_and_emits_pinch_end_on_lift() {
        let mut g = TouchGesture::default();
        let t0 = Instant::now();
        let cfg = default_cfg();
        // Density 2.0: initial span = 100px (50pt). Spread symmetrically to 160px (80pt).
        assert!(
            upd(
                &mut g,
                &[pt(1, 200., 300.), pt(2, 300., 300.)],
                false,
                2.0,
                cfg,
                true,
                false,
                t0
            )
            .is_empty()
        );
        let actions = upd(
            &mut g,
            &[pt(1, 170., 300.), pt(2, 330., 300.)],
            false,
            2.0,
            cfg,
            true,
            false,
            t0 + Duration::from_millis(16),
        );
        assert_eq!(
            actions,
            vec![
                GestureAction::Pinch {
                    focal: (250., 300.),
                    ratio: 1.0,
                },
                GestureAction::Pinch {
                    focal: (250., 300.),
                    ratio: 1.6,
                },
            ]
        );
        // Lifting one finger ends the pinch and consumes the remaining contact.
        assert_eq!(
            upd(
                &mut g,
                &[pt(1, 170., 300.)],
                false,
                2.0,
                cfg,
                true,
                false,
                t0 + Duration::from_millis(32)
            ),
            vec![GestureAction::PinchEnd]
        );
        assert!(
            upd(
                &mut g,
                &[],
                false,
                2.0,
                cfg,
                true,
                false,
                t0 + Duration::from_millis(48)
            )
            .is_empty()
        );
    }

    #[test]
    fn three_finger_drag_pans_zoomed_viewport_without_remote_input_even_view_only() {
        let mut g = TouchGesture::default();
        let t0 = Instant::now();
        let cfg = default_cfg();
        assert!(
            upd(
                &mut g,
                &[pt(1, 100., 100.), pt(2, 200., 100.), pt(3, 300., 100.)],
                false,
                2.0,
                cfg,
                false,
                false,
                t0,
            )
            .is_empty()
        );
        let actions = upd(
            &mut g,
            &[pt(1, 140., 160.), pt(2, 240., 160.), pt(3, 340., 160.)],
            false,
            2.0,
            cfg,
            false,
            false,
            t0 + Duration::from_millis(16),
        );
        assert_eq!(actions, vec![GestureAction::Pan { delta: (40., 60.) }]);

        // Dropping from 3 fingers to 2 or 1 stays consumed and never scrolls or clicks.
        assert!(
            upd(
                &mut g,
                &[pt(1, 140., 220.), pt(2, 240., 220.)],
                false,
                2.0,
                cfg,
                true,
                false,
                t0 + Duration::from_millis(32),
            )
            .is_empty()
        );
        assert!(
            upd(
                &mut g,
                &[],
                false,
                2.0,
                cfg,
                true,
                false,
                t0 + Duration::from_millis(48)
            )
            .is_empty()
        );
    }

    #[test]
    fn single_tap_long_press_direct_drag_and_relative_double_tap_drag() {
        let mut g = TouchGesture::default();
        let t0 = Instant::now();
        let direct = default_cfg();

        // Single tap -> left click (kind 3).
        upd(
            &mut g,
            &[pt(1, 100., 100.)],
            false,
            2.0,
            direct,
            true,
            false,
            t0,
        );
        assert_eq!(
            upd(
                &mut g,
                &[],
                false,
                2.0,
                direct,
                true,
                false,
                t0 + Duration::from_millis(80)
            ),
            vec![GestureAction::Input {
                kind: 3,
                pos: (100., 100.),
                delta: (0., 0.),
            }]
        );

        // Long press (500ms) -> right click (kind 4), lift does not left click.
        let t1 = t0 + Duration::from_millis(500);
        upd(
            &mut g,
            &[pt(2, 120., 120.)],
            false,
            2.0,
            direct,
            true,
            false,
            t1,
        );
        assert!(g.tick(t1 + Duration::from_millis(400), true).is_empty());
        assert_eq!(
            g.tick(t1 + LONG_PRESS_DURATION, true),
            vec![GestureAction::RightClick {
                kind: 4,
                pos: (120., 120.),
            }]
        );
        assert!(
            upd(
                &mut g,
                &[],
                false,
                2.0,
                direct,
                true,
                false,
                t1 + Duration::from_millis(600)
            )
            .is_empty()
        );

        // Trackpad double-tap-and-hold drags with kind 11 -> 8 -> 12.
        let trackpad = TouchConfig {
            relative: true,
            ..direct
        };
        let t2 = t1 + Duration::from_secs(1);
        upd(
            &mut g,
            &[pt(3, 200., 200.)],
            false,
            2.0,
            trackpad,
            true,
            false,
            t2,
        );
        assert_eq!(
            upd(
                &mut g,
                &[],
                false,
                2.0,
                trackpad,
                true,
                false,
                t2 + Duration::from_millis(50)
            ),
            vec![GestureAction::Input {
                kind: 9,
                pos: (200., 200.),
                delta: (0., 0.),
            }]
        );
        assert_eq!(
            upd(
                &mut g,
                &[pt(4, 210., 205.)],
                false,
                2.0,
                trackpad,
                true,
                false,
                t2 + Duration::from_millis(180),
            ),
            vec![GestureAction::Input {
                kind: 11,
                pos: (210., 205.),
                delta: (0., 0.),
            }]
        );
        assert_eq!(
            upd(
                &mut g,
                &[pt(4, 260., 225.)],
                false,
                2.0,
                trackpad,
                true,
                false,
                t2 + Duration::from_millis(210),
            ),
            vec![GestureAction::Input {
                kind: 8,
                pos: (0., 0.),
                delta: (50., 20.),
            }]
        );
        assert_eq!(
            upd(
                &mut g,
                &[],
                false,
                2.0,
                trackpad,
                true,
                false,
                t2 + Duration::from_millis(260)
            ),
            vec![GestureAction::Input {
                kind: 12,
                pos: (0., 0.),
                delta: (0., 0.),
            }]
        );
    }

    #[test]
    fn adding_second_finger_during_direct_drag_releases_button_before_scrolling() {
        let mut g = TouchGesture::default();
        let t0 = Instant::now();
        let cfg = TouchConfig {
            pinch_zoom: false,
            ..default_cfg()
        };
        upd(
            &mut g,
            &[pt(1, 100., 100.)],
            false,
            1.0,
            cfg,
            true,
            false,
            t0,
        );
        let drag = upd(
            &mut g,
            &[pt(1, 120., 100.)],
            false,
            1.0,
            cfg,
            true,
            false,
            t0 + Duration::from_millis(16),
        );
        assert_eq!(drag.len(), 2); // kind 1 + kind 0
        let join = upd(
            &mut g,
            &[pt(1, 120., 100.), pt(2, 160., 100.)],
            false,
            1.0,
            cfg,
            true,
            false,
            t0 + Duration::from_millis(32),
        );
        assert_eq!(
            join,
            vec![GestureAction::Input {
                kind: 2,
                pos: (120., 100.),
                delta: (0., 0.),
            }]
        );
    }

    #[test]
    fn view_only_staggered_two_finger_touch_still_allows_pinch_zoom() {
        let mut g = TouchGesture::default();
        let t0 = Instant::now();
        let cfg = default_cfg();
        // Finger 1 lands slightly before Finger 2 while control is false.
        assert!(
            upd(
                &mut g,
                &[pt(1, 200., 300.)],
                false,
                2.0,
                cfg,
                false,
                false,
                t0
            )
            .is_empty()
        );
        assert!(
            upd(
                &mut g,
                &[pt(1, 200., 300.), pt(2, 300., 300.)],
                false,
                2.0,
                cfg,
                false,
                false,
                t0 + Duration::from_millis(10),
            )
            .is_empty()
        );
        let actions = upd(
            &mut g,
            &[pt(1, 160., 300.), pt(2, 340., 300.)],
            false,
            2.0,
            cfg,
            false,
            false,
            t0 + Duration::from_millis(26),
        );
        assert_eq!(
            actions,
            vec![
                GestureAction::Pinch {
                    focal: (250., 300.),
                    ratio: 1.0,
                },
                GestureAction::Pinch {
                    focal: (250., 300.),
                    ratio: 1.8,
                },
            ]
        );
    }

    #[test]
    fn view_only_one_finger_pans_when_zoomed() {
        let mut g = TouchGesture::default();
        let t0 = Instant::now();
        let cfg = default_cfg();
        assert!(
            upd(
                &mut g,
                &[pt(1, 200., 300.)],
                false,
                2.0,
                cfg,
                false,
                true,
                t0
            )
            .is_empty()
        );
        assert_eq!(
            upd(
                &mut g,
                &[pt(1, 240., 330.)],
                false,
                2.0,
                cfg,
                false,
                true,
                t0 + Duration::from_millis(16),
            ),
            vec![GestureAction::Pan { delta: (40., 30.) }]
        );
        assert!(
            upd(
                &mut g,
                &[],
                false,
                2.0,
                cfg,
                false,
                true,
                t0 + Duration::from_millis(32)
            )
            .is_empty()
        );
    }
}
