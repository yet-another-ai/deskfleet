import CoreGraphics

internal struct PageCaptureRequest: Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

/// Clamps an optional CSS-point capture rectangle to the WKWebView bounds.
/// Returns `nil` when the resulting region has no positive area.
internal func clampPageCaptureRect(_ request: PageCaptureRequest?, bounds: CGRect) -> CGRect? {
    let cleanBounds = bounds.standardized
    guard cleanBounds.width > 0, cleanBounds.height > 0 else { return nil }
    guard let request else { return cleanBounds }
    guard request.x.isFinite, request.y.isFinite, request.width.isFinite, request.height.isFinite,
          request.width > 0, request.height > 0 else {
        return nil
    }
    let requested = CGRect(x: request.x, y: request.y, width: request.width, height: request.height)
    let clamped = cleanBounds.intersection(requested)
    guard !clamped.isNull, !clamped.isEmpty, clamped.width > 0, clamped.height > 0 else {
        return nil
    }
    return clamped
}
