//! Pure custom-view IME state transitions and multi-surface attachment slot
//! shared between the OHOS runtime and host-side unit tests.

use std::collections::VecDeque;

use nsh_core::NodeId;

const MAX_RECENT_ROUTES: usize = 16;

/// Largest exact 53-bit JavaScript safe integer (`Number.MAX_SAFE_INTEGER`)
/// used as the monotonic custom-IME attachment token ceiling.
pub(crate) const CUSTOM_IME_MAX_TOKEN: u64 = (1u64 << 53) - 1;

/// Validates a JavaScript `number` attachment token in `1..=2^53 - 1`.
pub(crate) fn decode_js_token(token: f64) -> Option<u64> {
    if !token.is_finite()
        || token.fract() != 0.0
        || token < 1.0
        || token > CUSTOM_IME_MAX_TOKEN as f64
    {
        return None;
    }
    Some(token as u64)
}

/// Active custom-view IMF attachment scoped to a single `NshSurface`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CustomImeAttachment {
    pub(crate) token: u64,
    pub(crate) surface_id: usize,
    pub(crate) node_id: NodeId,
    pub(crate) window_id: i32,
    pub(crate) show_keyboard: bool,
    pub(crate) rect: [i32; 4],
}

/// Wire command decision produced when updating [`CustomImeSlot`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CustomImeWireAction {
    None,
    Attach(CustomImeAttachment),
    Cursor(CustomImeAttachment),
}

/// Per-session custom-view IME ownership slot preventing one `NshSurface` from
/// detaching or hijacking another surface's active IMF session, with monotonic
/// attachment tokens so stale or cross-surface callbacks can never misroute.
pub(crate) struct CustomImeSlot<R> {
    next_token: u64,
    owner_surface: Option<(usize, R)>,
    active: Option<(CustomImeAttachment, R)>,
    recent_routes: VecDeque<(u64, R)>,
}

impl<R> Default for CustomImeSlot<R> {
    fn default() -> Self {
        Self {
            next_token: 0,
            owner_surface: None,
            active: None,
            recent_routes: VecDeque::new(),
        }
    }
}

impl<R> CustomImeSlot<R> {
    fn alloc_token(&mut self) -> u64 {
        self.next_token = if self.next_token >= CUSTOM_IME_MAX_TOKEN {
            1
        } else {
            self.next_token + 1
        };
        self.next_token
    }

    fn is_owner(&self, surface_id: usize) -> bool {
        self.owner_surface
            .as_ref()
            .is_none_or(|(owner_id, _)| *owner_id == surface_id)
    }

    pub(crate) fn claim_surface(
        &mut self,
        surface_id: usize,
        route: R,
    ) -> Option<(CustomImeAttachment, R)> {
        self.owner_surface = Some((surface_id, route));
        if self
            .active
            .as_ref()
            .is_some_and(|(cur, _)| cur.surface_id != surface_id)
        {
            self.active.take()
        } else {
            None
        }
    }

    pub(crate) fn owner_route(&self) -> Option<&R> {
        self.owner_surface.as_ref().map(|(_, route)| route)
    }

    pub(crate) fn release_surface(&mut self, surface_id: usize) {
        if self
            .owner_surface
            .as_ref()
            .is_some_and(|(id, _)| *id == surface_id)
        {
            self.owner_surface = None;
        }
    }

    pub(crate) fn can_own_main_window_focus(
        &self,
        surface_id: usize,
        is_route_eligible: impl FnOnce(&R) -> bool,
    ) -> bool {
        self.owner_surface
            .as_ref()
            .is_none_or(|(owner_id, owner_route)| {
                *owner_id == surface_id || !is_route_eligible(owner_route)
            })
    }

    pub(crate) fn is_attached(&self, surface_id: usize, node_id: NodeId) -> bool {
        self.is_owner(surface_id)
            && self
                .active
                .as_ref()
                .is_some_and(|(cur, _)| cur.surface_id == surface_id && cur.node_id == node_id)
    }

    pub(crate) fn is_token_active(&self, surface_id: usize, token: u64, node_id: NodeId) -> bool {
        token != 0
            && self.is_owner(surface_id)
            && self.active.as_ref().is_some_and(|(cur, _)| {
                cur.surface_id == surface_id && cur.token == token && cur.node_id == node_id
            })
    }

    pub(crate) fn show_token(&self, surface_id: usize, node_id: NodeId) -> Option<u64> {
        if !self.is_owner(surface_id) {
            return None;
        }
        self.active.as_ref().and_then(|(cur, _)| {
            (cur.surface_id == surface_id && cur.node_id == node_id && cur.show_keyboard)
                .then_some(cur.token)
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn attach(
        &mut self,
        surface_id: usize,
        node_id: NodeId,
        window_id: i32,
        show_keyboard: bool,
        rect: [i32; 4],
        route: R,
        is_route_eligible: impl FnOnce(&R) -> bool,
    ) -> (CustomImeWireAction, Option<(CustomImeAttachment, R)>)
    where
        R: Clone,
    {
        if let Some((owner_id, owner_route)) = self.owner_surface.as_ref()
            && *owner_id != surface_id
            && is_route_eligible(owner_route)
        {
            return (CustomImeWireAction::None, None);
        }
        self.owner_surface = Some((surface_id, route.clone()));
        if let Some((cur, cur_route)) = self.active.as_mut()
            && cur.surface_id == surface_id
            && cur.node_id == node_id
            && cur.window_id == window_id
            && cur.show_keyboard == show_keyboard
        {
            if cur.rect == rect {
                return (CustomImeWireAction::None, None);
            }
            cur.rect = rect;
            *cur_route = route;
            return (CustomImeWireAction::Cursor(*cur), None);
        }
        let displaced = self
            .active
            .take()
            .filter(|(prev, _)| prev.surface_id != surface_id);
        let token = self.alloc_token();
        let next = CustomImeAttachment {
            token,
            surface_id,
            node_id,
            window_id,
            show_keyboard,
            rect,
        };
        self.active = Some((next, route.clone()));
        if self.recent_routes.len() >= MAX_RECENT_ROUTES {
            self.recent_routes.pop_front();
        }
        self.recent_routes.push_back((token, route));
        (CustomImeWireAction::Attach(next), displaced)
    }

    pub(crate) fn detach(&mut self, surface_id: usize) -> bool {
        if self
            .active
            .as_ref()
            .is_some_and(|(cur, _)| cur.surface_id == surface_id)
        {
            self.active.take();
            true
        } else {
            false
        }
    }

    pub(crate) fn clear_if_token_matches(
        &mut self,
        surface_id: usize,
        token: u64,
        node_id: NodeId,
    ) -> bool {
        if token != 0
            && self.active.as_ref().is_some_and(|(cur, _)| {
                cur.surface_id == surface_id && cur.token == token && cur.node_id == node_id
            })
        {
            self.active.take();
            true
        } else {
            false
        }
    }

    pub(crate) fn active_route_for_token(&self, token: u64) -> Option<&R> {
        if token == 0 {
            return None;
        }
        self.active.as_ref().and_then(|(cur, route)| {
            (cur.token == token && self.is_owner(cur.surface_id)).then_some(route)
        })
    }

    pub(crate) fn route_for_token(&self, token: u64) -> Option<&R> {
        if token == 0 {
            return None;
        }
        if let Some((cur, route)) = self.active.as_ref()
            && cur.token == token
        {
            return Some(route);
        }
        self.recent_routes
            .iter()
            .rev()
            .find_map(|(t, route)| (*t == token).then_some(route))
    }

    pub(crate) fn clear(&mut self) {
        self.owner_surface.take();
        self.active.take();
        self.recent_routes.clear();
    }
}

/// Updates a native editor's composition ownership without disturbing custom-view
/// or another native editor's active composition. Returns whether `node_id` was
/// previously the composing native editor.
pub(crate) fn set_native_composing(
    native_composing: &mut Option<NodeId>,
    custom_ime_composing: Option<NodeId>,
    composing: &mut bool,
    node_id: NodeId,
    active: bool,
) -> bool {
    let was = *native_composing == Some(node_id);
    if active {
        *native_composing = Some(node_id);
    } else if was {
        *native_composing = None;
    }
    *composing = native_composing.is_some() || custom_ime_composing.is_some();
    was
}

/// Ends an active custom-view IME composition if it matches `expected` (or any
/// active custom composition when `expected` is `None`), returning the node ID
/// that must receive `CompositionChange { composing: false, text: "" }`.
pub(crate) fn end_composition(
    native_composing: Option<NodeId>,
    composing: &mut bool,
    custom_ime_composing: &mut Option<NodeId>,
    custom_ime_composing_token: &mut u64,
    custom_ime_preview: &mut String,
    expected: Option<NodeId>,
) -> Option<NodeId> {
    let matches = match (*custom_ime_composing, expected) {
        (Some(id), None) => Some(id),
        (Some(id), Some(want)) if id == want => Some(id),
        _ => None,
    };
    if matches.is_some() {
        *custom_ime_composing = None;
        *custom_ime_composing_token = 0;
        custom_ime_preview.clear();
        *composing = native_composing.is_some();
    }
    matches
}

/// Applies an incoming `"preview"` update, returning `Some(composing)` when a
/// `CompositionChange` event should be dispatched, or `None` for no-op updates
/// (empty preview while not composing, or identical repeated preview text).
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_preview(
    native_composing: Option<NodeId>,
    composing: &mut bool,
    custom_ime_composing: &mut Option<NodeId>,
    custom_ime_composing_token: &mut u64,
    custom_ime_preview: &mut String,
    token: u64,
    focused_id: NodeId,
    text: &str,
) -> Option<bool> {
    if text.is_empty() {
        if *custom_ime_composing != Some(focused_id) {
            return None;
        }
        *custom_ime_composing = None;
        *custom_ime_composing_token = 0;
        custom_ime_preview.clear();
        *composing = native_composing.is_some();
        return Some(false);
    }
    if *custom_ime_composing == Some(focused_id)
        && *custom_ime_composing_token == token
        && custom_ime_preview == text
    {
        *composing = true;
        return None;
    }
    *custom_ime_composing = Some(focused_id);
    *custom_ime_composing_token = token;
    custom_ime_preview.clear();
    custom_ime_preview.push_str(text);
    *composing = true;
    Some(true)
}

/// Clears `custom_ime_dismissed` once keyboard focus leaves the dismissed node.
pub(crate) fn sync_dismissed(
    custom_ime_dismissed: &mut Option<NodeId>,
    focused_id: Option<NodeId>,
) {
    if custom_ime_dismissed.is_some_and(|dismissed| focused_id != Some(dismissed)) {
        *custom_ime_dismissed = None;
    }
}

/// Clears `custom_ime_attach_failed` once keyboard focus leaves the failed node.
pub(crate) fn sync_attach_failed(
    custom_ime_attach_failed: &mut Option<NodeId>,
    focused_id: Option<NodeId>,
) {
    if custom_ime_attach_failed.is_some_and(|failed| focused_id != Some(failed)) {
        *custom_ime_attach_failed = None;
    }
}

/// Returns whether a mobile custom view's soft keyboard was explicitly dismissed
/// (e.g. via `keyboardDismissMode="onDrag"`) and must stay detached until explicit refocus.
pub(crate) fn is_dismissed_suppressed(
    is_desktop: bool,
    custom_ime_dismissed: Option<NodeId>,
    node_id: NodeId,
) -> bool {
    !is_desktop && custom_ime_dismissed == Some(node_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_ime_composition_dismissal_and_attach_failure_backoff() {
        let mut slot: CustomImeSlot<usize> = CustomImeSlot::default();
        let mut composing = false;
        let mut native_composing: Option<NodeId> = None;
        let mut custom_composing: Option<NodeId> = None;
        let mut custom_token: u64 = 0;
        let mut custom_preview = String::new();

        let (CustomImeWireAction::Attach(att), _) =
            slot.attach(1, 42, 7, true, [10, 20, 1, 1], 1, |_| true)
        else {
            panic!("expected attach");
        };

        // Preview deduplicates identical text, ignores empty when idle, and sets composing.
        assert_eq!(
            apply_preview(
                native_composing,
                &mut composing,
                &mut custom_composing,
                &mut custom_token,
                &mut custom_preview,
                att.token,
                42,
                ""
            ),
            None
        );
        assert_eq!(
            apply_preview(
                native_composing,
                &mut composing,
                &mut custom_composing,
                &mut custom_token,
                &mut custom_preview,
                att.token,
                42,
                "ni"
            ),
            Some(true)
        );
        assert_eq!(
            apply_preview(
                native_composing,
                &mut composing,
                &mut custom_composing,
                &mut custom_token,
                &mut custom_preview,
                att.token,
                42,
                "ni"
            ),
            None
        );
        assert!(composing);

        // Unfocused native Input clearing native_composing must not clobber custom composition.
        assert!(!set_native_composing(
            &mut native_composing,
            custom_composing,
            &mut composing,
            99,
            false
        ));
        assert!(composing);

        // Ending composition clears composing and preview; subsequent end is a no-op.
        assert_eq!(
            end_composition(
                native_composing,
                &mut composing,
                &mut custom_composing,
                &mut custom_token,
                &mut custom_preview,
                Some(42)
            ),
            Some(42)
        );
        assert!(!composing);
        assert!(custom_preview.is_empty());

        // Dismissing keyboard detaches token and suppresses mobile reattach until focus changes.
        assert!(slot.detach(1));
        let mut dismissed = Some(42);
        assert!(!slot.is_token_active(1, att.token, 42));
        assert!(is_dismissed_suppressed(false, dismissed, 42));
        assert!(!is_dismissed_suppressed(true, dismissed, 42));
        sync_dismissed(&mut dismissed, Some(42));
        assert_eq!(dismissed, Some(42));
        sync_dismissed(&mut dismissed, Some(43));
        assert_eq!(dismissed, None);

        // Attach-failure backoff remembers failed node across passive batches, clears on focus change.
        let mut attach_failed = Some(42);
        sync_attach_failed(&mut attach_failed, Some(42));
        assert_eq!(attach_failed, Some(42));
        sync_attach_failed(&mut attach_failed, Some(43));
        assert_eq!(attach_failed, None);
    }

    #[test]
    fn cross_surface_ownership_and_53_bit_tokens() {
        let mut slot: CustomImeSlot<usize> = CustomImeSlot::default();
        slot.claim_surface(1, 1);
        assert_eq!(slot.owner_route(), Some(&1));
        let (CustomImeWireAction::Attach(a), displaced_a) =
            slot.attach(1, 42, 7, true, [0, 0, 1, 1], 1, |_| true)
        else {
            panic!("expected attach for surface 1");
        };
        assert!(displaced_a.is_none());
        assert_eq!(slot.active_route_for_token(a.token), Some(&1));

        // Same surface rect change preserves token; unrelated surface cannot hijack.
        let (CustomImeWireAction::Cursor(moved), _) =
            slot.attach(1, 42, 7, true, [50, 80, 1, 1], 1, |_| true)
        else {
            panic!("expected cursor");
        };
        assert_eq!(moved.token, a.token);
        assert_eq!(
            slot.attach(2, 42, 7, true, [50, 80, 1, 1], 2, |_| true).0,
            CustomImeWireAction::None
        );

        // Claiming surface 2 displaces surface 1 and gives surface 2 a distinct token.
        assert_eq!(slot.claim_surface(2, 2), Some((moved, 1)));
        assert!(!slot.is_token_active(1, a.token, 42));
        let (CustomImeWireAction::Attach(b), _) =
            slot.attach(2, 42, 7, true, [50, 80, 1, 1], 2, |_| true)
        else {
            panic!("expected attach for surface 2");
        };
        assert_ne!(b.token, a.token);
        assert_eq!(slot.route_for_token(a.token), Some(&1));
        assert_eq!(slot.active_route_for_token(a.token), None);
        assert!(slot.is_token_active(2, b.token, 42));

        // Detaching without releasing ownership keeps surface 1 from stealing; releasing allows it.
        assert!(slot.detach(2));
        assert!(!slot.can_own_main_window_focus(1, |_| true));
        slot.release_surface(2);
        assert_eq!(slot.owner_route(), None);
        assert!(slot.can_own_main_window_focus(1, |_| true));

        // Token validation stays within JS safe integer range and wraps at CUSTOM_IME_MAX_TOKEN.
        assert_eq!(decode_js_token(0.0), None);
        assert_eq!(decode_js_token(1.5), None);
        assert_eq!(decode_js_token(f64::NAN), None);
        assert_eq!(
            decode_js_token(CUSTOM_IME_MAX_TOKEN as f64),
            Some(CUSTOM_IME_MAX_TOKEN)
        );
        assert_eq!(decode_js_token((CUSTOM_IME_MAX_TOKEN + 1) as f64), None);

        slot.next_token = CUSTOM_IME_MAX_TOKEN;
        let (CustomImeWireAction::Attach(wrapped), _) =
            slot.attach(1, 11, 100, false, [0, 0, 1, 1], 1, |_| true)
        else {
            panic!("expected wrapped attach");
        };
        assert_eq!(wrapped.token, 1);
    }
}
