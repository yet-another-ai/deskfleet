//! UI-owned selection state and menu generations, with no native handles.
use std::cell::{Cell, RefCell};

#[derive(Default)]
pub(crate) struct State {
    pub(crate) handles: Cell<[bool; 2]>,
    pub(crate) range: Cell<Option<(usize, usize)>>,
    pub(crate) menu: Cell<bool>,
    pub(crate) desktop: Cell<bool>,
    pub(crate) generation: Cell<u32>,
    pub(crate) geometry: RefCell<super::layout::Geometry>,
}
impl State {
    pub(crate) fn invalidate_menu(&self) {
        self.generation
            .set(self.generation.get().wrapping_add(1).max(1));
    }
    /// Lifting the long-press contact keeps the callbacks of its visible menu valid.
    pub(crate) fn open_menu(&self, selected: bool) -> bool {
        if !selected || self.menu.replace(true) {
            return false;
        }
        self.invalidate_menu();
        true
    }
}

/// What a deactivating node should do with its selection state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DeactivateAction {
    /// Highlighted child member only: clear its local highlight without
    /// disturbing the area's `SelectionModel`.
    ClearLocal,
    /// Selection owner inside a still-active selectable container: re-home the
    /// `selection_area` onto the container root so virtualized document
    /// selections survive scrolling an endpoint row out of view.
    RehomeToAreaRoot,
    /// Standalone owner or container itself deactivating: clear the whole
    /// selection.
    ClearAll,
}

pub(crate) fn deactivate_action(
    keep_anchor: bool,
    owns_area: bool,
    can_rehome_to_area_root: bool,
) -> DeactivateAction {
    if !owns_area {
        DeactivateAction::ClearLocal
    } else if keep_anchor && can_rehome_to_area_root {
        DeactivateAction::RehomeToAreaRoot
    } else {
        DeactivateAction::ClearAll
    }
}

/// Normalizes a desktop window ID so a `<Window>` hosted inside the main
/// application window compares equal to `ROOT_ID`.
pub(crate) fn normalize_desktop_window(
    window: nsh_core::NodeId,
    hosted_main_window: Option<nsh_core::NodeId>,
) -> nsh_core::NodeId {
    if hosted_main_window == Some(window) {
        nsh_core::ROOT_ID
    } else {
        window
    }
}

/// Returns whether a selection owner belongs to `target_window` and has an
/// active non-empty selection visible in the tree.
pub(crate) fn selection_matches_window(
    visible: bool,
    has_selection: bool,
    selection_window: nsh_core::NodeId,
    target_window: nsh_core::NodeId,
    hosted_main_window: Option<nsh_core::NodeId>,
) -> bool {
    visible
        && has_selection
        && normalize_desktop_window(selection_window, hosted_main_window)
            == normalize_desktop_window(target_window, hosted_main_window)
}

/// Resolves the active window and whether `focus_node` / `candidate_input`
/// belong to that active window so stale focus/input from another window cannot
/// steal desktop menu-bar or context-menu edit roles.
pub(crate) fn resolve_desktop_menu_window(
    context_target_window: Option<nsh_core::NodeId>,
    focused_subwindow: Option<nsh_core::NodeId>,
    main_window_focused: bool,
    focus_node_window: Option<nsh_core::NodeId>,
    candidate_input_window: Option<nsh_core::NodeId>,
    hosted_main_window: Option<nsh_core::NodeId>,
) -> (nsh_core::NodeId, bool, bool) {
    let active_window = context_target_window
        .or(focused_subwindow)
        .or_else(|| main_window_focused.then_some(nsh_core::ROOT_ID))
        .or(focus_node_window)
        .or(candidate_input_window)
        .unwrap_or(nsh_core::ROOT_ID);
    let norm_active = normalize_desktop_window(active_window, hosted_main_window);
    let focus_in_window = focus_node_window
        .is_some_and(|w| normalize_desktop_window(w, hosted_main_window) == norm_active);
    let input_in_window = candidate_input_window
        .is_some_and(|w| normalize_desktop_window(w, hosted_main_window) == norm_active);
    (active_window, focus_in_window, input_in_window)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_visible_menu_keeps_its_generation_until_dismissed_or_selection_changes() {
        let state = State::default();
        assert!(!state.open_menu(state.range.get().is_some()));
        state.range.set(Some((0, 5)));
        assert!(state.open_menu(state.range.get().is_some()));
        let shown = state.generation.get();
        assert!(!state.open_menu(state.range.get().is_some()));
        assert_eq!(state.generation.get(), shown);
        state.menu.set(false);
        assert!(state.open_menu(state.range.get().is_some()));
        assert_ne!(state.generation.get(), shown);
        let reopened = state.generation.get();
        state.invalidate_menu();
        assert_ne!(state.generation.get(), reopened);
        state.generation.set(u32::MAX);
        state.invalidate_menu();
        assert_eq!(state.generation.get(), 1);
    }

    #[test]
    fn selection_document_survives_unmounting_middle_and_endpoint_rows() {
        use nsh_core::{
            Bounds, Point, Points, Size,
            selection::{DocumentLine, SelectionDocument, SelectionModel, SelectionTexts},
        };
        use std::sync::Arc;

        struct DocTexts {
            doc: SelectionDocument,
            rows: Vec<(u64, u32, &'static str, f32)>,
        }
        impl SelectionTexts for DocTexts {
            fn len(&self) -> usize {
                self.rows.len()
            }
            fn content(&self, i: usize) -> &str {
                self.rows[i].2
            }
            fn frame(&self, i: usize) -> Bounds<Points> {
                Bounds::new(
                    Point::new(Points(0.0), Points(self.rows[i].3)),
                    Size::new(Points(200.0), Points(20.0)),
                )
            }
            fn offset_at(&self, i: usize, point: Point<Points>) -> u32 {
                let len = self.rows[i].2.encode_utf16().count() as u32;
                if point.x.0 <= 1.0 { 0 } else { len }
            }
            fn key(&self, i: usize) -> u64 {
                self.rows[i].0
            }
            fn document(&self) -> Option<SelectionDocument> {
                Some(self.doc.clone())
            }
            fn document_line(&self, i: usize) -> Option<u32> {
                Some(self.rows[i].1)
            }
        }

        let source: Arc<str> = Arc::from("alpha\nbeta\ngamma");
        let doc = SelectionDocument::new(
            vec![source],
            vec![
                DocumentLine {
                    id: 0,
                    key: 0,
                    source: 0,
                    start: 0,
                    end: 5,
                },
                DocumentLine {
                    id: 1,
                    key: 1,
                    source: 0,
                    start: 6,
                    end: 10,
                },
                DocumentLine {
                    id: 2,
                    key: 2,
                    source: 0,
                    start: 11,
                    end: 16,
                },
            ],
        );

        let all_rows = DocTexts {
            doc: doc.clone(),
            rows: vec![
                (101, 0, "alpha", 0.0),
                (102, 1, "beta", 20.0),
                (103, 2, "gamma", 40.0),
            ],
        };
        let mut model = SelectionModel::new();
        model.press(&all_rows, Point::new(Points(0.0), Points(10.0)), 1, false);
        model.drag(&all_rows, Point::new(Points(150.0), Points(50.0)));
        assert_eq!(model.text(&all_rows), "alpha\nbeta\ngamma");

        // Middle row unmounts -> ClearLocal; endpoint row unmounts -> RehomeToAreaRoot; container -> ClearAll.
        assert_eq!(
            deactivate_action(false, false, true),
            DeactivateAction::ClearLocal
        );
        assert_eq!(
            deactivate_action(true, true, true),
            DeactivateAction::RehomeToAreaRoot
        );
        assert_eq!(
            deactivate_action(true, true, false),
            DeactivateAction::ClearAll
        );
        assert_eq!(
            deactivate_action(false, true, true),
            DeactivateAction::ClearAll
        );

        let only_gamma = DocTexts {
            doc: doc.clone(),
            rows: vec![(103, 2, "gamma", 40.0)],
        };
        model.texts_changed(&only_gamma);
        assert_eq!(model.text(&only_gamma), "alpha\nbeta\ngamma");

        // Collapsed desktop anchor survives unmounting row 101 so Shift+Click extends from it.
        let mut anchored = SelectionModel::new();
        anchored.press(&all_rows, Point::new(Points(0.0), Points(10.0)), 1, false);
        assert!(anchored.is_empty());
        anchored.texts_changed(&only_gamma);
        anchored.press(
            &only_gamma,
            Point::new(Points(150.0), Points(50.0)),
            1,
            true,
        );
        assert_eq!(anchored.text(&only_gamma), "alpha\nbeta\ngamma");
    }

    #[test]
    fn shift_click_extend_and_multi_window_scoping() {
        let area: RefCell<Option<u32>> = RefCell::new(Some(1));
        let updated = {
            let mut slot = area.borrow_mut();
            slot.as_mut().map(|v| *v += 1).is_some()
        };
        assert!(updated);
        assert_eq!(*area.borrow(), Some(2));

        const WIN_A: nsh_core::NodeId = 10;
        const WIN_B: nsh_core::NodeId = 20;
        assert!(!selection_matches_window(true, true, WIN_A, WIN_B, None));
        assert!(selection_matches_window(
            true,
            true,
            WIN_A,
            nsh_core::ROOT_ID,
            Some(WIN_A)
        ));
        assert_eq!(
            resolve_desktop_menu_window(None, Some(WIN_B), false, Some(WIN_A), Some(WIN_A), None),
            (WIN_B, false, false)
        );
        assert_eq!(
            resolve_desktop_menu_window(
                Some(WIN_B),
                None,
                true,
                Some(nsh_core::ROOT_ID),
                None,
                None
            ),
            (WIN_B, false, false)
        );
    }
}
