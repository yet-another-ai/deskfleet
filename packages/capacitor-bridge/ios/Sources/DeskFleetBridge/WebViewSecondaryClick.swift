import UIKit
import WebKit

/// Translates iPadOS indirect-pointer secondary clicks (trackpad two-finger press / mouse right-click)
/// on the Capacitor `WKWebView` into cancelable DOM `contextmenu` events without affecting touch gestures.
final class WebViewSecondaryClickBridge: NSObject, UIGestureRecognizerDelegate {
    private static let dispatchScript = """
    const vp = window.visualViewport;
    const scale = vp && vp.scale > 0 ? vp.scale : 1;
    const clientX = x / scale + (vp ? vp.offsetLeft : 0);
    const clientY = y / scale + (vp ? vp.offsetTop : 0);
    const target = document.elementFromPoint(clientX, clientY);
    if (!target) return false;
    const openMenu = document.querySelector('[role="menu"][data-state="open"]');
    if (openMenu && !openMenu.contains(target)) {
      openMenu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    }
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, view: window, button: 2, buttons: 2, clientX, clientY });
    target.dispatchEvent(event);
    return event.defaultPrevented;
    """

    private weak var webView: WKWebView?
    private var recognizer: UITapGestureRecognizer?

    func install(on webView: WKWebView) {
        if self.webView === webView, recognizer != nil { return }
        remove()
        let tap = UITapGestureRecognizer(target: self, action: #selector(handleSecondaryClick(_:)))
        tap.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirectPointer.rawValue)]
        tap.buttonMaskRequired = .secondary
        tap.cancelsTouchesInView = true
        tap.delaysTouchesEnded = true
        tap.delegate = self
        webView.addGestureRecognizer(tap)
        self.webView = webView
        self.recognizer = tap
    }

    func remove() {
        if let recognizer { recognizer.view?.removeGestureRecognizer(recognizer) }
        recognizer = nil
        webView = nil
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        gestureRecognizer !== recognizer || touch.type == .indirectPointer
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive event: UIEvent) -> Bool {
        gestureRecognizer !== recognizer || event.buttonMask.contains(.secondary)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer === recognizer,
              let webView,
              let otherView = other.view,
              otherView.isDescendant(of: webView) else { return false }
        return !(other is UIPanGestureRecognizer || other is UIPinchGestureRecognizer
            || other is UIHoverGestureRecognizer || other is UISwipeGestureRecognizer)
    }

    @objc private func handleSecondaryClick(_ sender: UITapGestureRecognizer) {
        guard sender.state == .ended, let webView else { return }
        let p = sender.location(in: webView)
        guard webView.bounds.contains(p) else { return }
        webView.callAsyncJavaScript(Self.dispatchScript, arguments: ["x": Double(p.x), "y": Double(p.y)], in: nil, in: .page, completionHandler: nil)
    }
}
