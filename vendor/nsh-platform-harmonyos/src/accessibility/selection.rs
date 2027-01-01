//! An accessibility provider has a structural root (0), a single focusable
//! element (1), and geometry-only spans for the visible selection or caret.
use nsh_core::{Bounds, Points};

/// The core reports line boxes in points relative to the keyboard sink.
/// Round shared edges consistently and discard invisible or degenerate boxes.
pub(crate) fn screen_line(
    line: Bounds<Points>,
    sink: (i32, i32),
    scale: f32,
    [left, top, right, bottom]: [i32; 4],
    caret: bool,
) -> Option<[i32; 4]> {
    let x = |p: f32| sink.0.saturating_add((p * scale).round() as i32);
    let y = |p: f32| sink.1.saturating_add((p * scale).round() as i32);
    let x0 = line.origin.x.0;
    let y0 = line.origin.y.0;
    let x1 = x0 + line.size.width.0;
    let y1 = y0 + line.size.height.0;
    if ![x0, y0, x1, y1, scale].into_iter().all(f32::is_finite) || scale <= 0.0 {
        return None;
    }
    // NSH represents an insertion point with zero width. Give only that
    // caret one physical pixel before clipping to the visible viewport.
    let start = x(x0);
    let end = if caret && line.size.width.0 == 0.0 {
        start.saturating_add(1)
    } else {
        x(x1)
    };
    let (left, top) = (left.max(start), top.max(y(y0)));
    let (right, bottom) = (right.min(end), bottom.min(y(y1)));
    (left < right && top < bottom).then_some([left, top, right, bottom])
}

#[derive(Default)]
pub(crate) struct Prefetch {
    pub(crate) parents: bool,
    pub(crate) siblings: bool,
    pub(crate) children: bool,
    pub(crate) recursive: bool,
}

impl Prefetch {
    /// ArkUI expects the requested node first. A reader may still have a
    /// line ID from before the selection collapsed or scrolled out of view.
    pub(crate) fn nodes(&self, id: i64, line_count: usize) -> Option<impl Iterator<Item = i32>> {
        let id = if id == -1 { 0 } else { i32::try_from(id).ok()? };
        let end = i32::try_from(line_count).ok()?.checked_add(2)?;
        if !(0..end).contains(&id) {
            return None;
        }
        let parents = if self.parents { id.min(2) } else { 0 };
        let element = id == 0 && (self.children || self.recursive);
        let lines = match id {
            0 => self.recursive,
            1 => self.children || self.recursive,
            _ => self.siblings,
        };
        let spans = 2..if lines { end } else { 2 };
        Some(
            std::iter::once(id)
                .chain((0..parents).rev())
                .chain(element.then_some(1))
                .chain(spans.filter(move |line| *line != id)),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_core::{Point, Size};

    fn line(x: f32, y: f32, width: f32, height: f32) -> Bounds<Points> {
        Bounds::new(
            Point::new(Points(x), Points(y)),
            Size::new(Points(width), Points(height)),
        )
    }

    #[test]
    fn clips_sink_relative_lines_at_fractional_density() {
        let map = |line| screen_line(line, (120, 230), 1.5, [100, 200, 180, 250], false);
        assert_eq!(map(line(-20., -30., 40., 25.)), Some([100, 200, 150, 222]));
        assert_eq!(map(line(-10., -5., 70., 25.)), Some([105, 222, 180, 250]));
        assert_eq!(map(line(0., 0., 0., 10.)), None);
        assert_eq!(map(line(0., 14., 10., 10.)), None);
        assert_eq!(map(line(f32::NAN, 0., 10., 10.)), None);
    }

    #[test]
    fn clips_the_caret_without_promoting_empty_selection_lines() {
        let map = |x, y| {
            screen_line(
                line(x, y, 0., 20.),
                (100, 200),
                2.,
                [100, 200, 180, 250],
                true,
            )
        };
        assert_eq!(map(0., 0.), Some([100, 200, 101, 240]));
        assert_eq!(map(39.5, -5.), Some([179, 200, 180, 230]));
        assert_eq!(map(40., 0.), None);
        assert_eq!(map(-1., 0.), None);
        assert_eq!(map(0., 25.), None);
    }

    #[test]
    fn reader_can_fetch_the_tree_or_one_line_with_relatives() {
        let mut query = Prefetch {
            children: true,
            ..Default::default()
        };
        let nodes = |q: &Prefetch, id| q.nodes(id, 3).unwrap().collect::<Vec<_>>();
        assert_eq!(nodes(&query, -1), [0, 1]);
        assert_eq!(nodes(&query, 1), [1, 2, 3, 4]);
        assert_eq!(nodes(&query, 3), [3]);
        query.recursive = true;
        assert_eq!(nodes(&query, 0), [0, 1, 2, 3, 4]);
        query.parents = true;
        query.siblings = true;
        assert_eq!(nodes(&query, 3), [3, 1, 0, 2, 4]);
        assert_eq!(nodes(&query, 1), [1, 0, 2, 3, 4]);
        assert!(query.nodes(2, 0).is_none());
        assert!(query.nodes(4, 2).is_none());
        assert!(query.nodes(-2, 3).is_none());
        assert!(query.nodes(i64::MAX, 3).is_none());
        assert_eq!(query.nodes(-1, 0).unwrap().collect::<Vec<_>>(), [0, 1]);
    }
}
