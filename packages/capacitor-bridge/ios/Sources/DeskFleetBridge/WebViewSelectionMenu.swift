import Capacitor
import UIKit
import WebKit

/// `WKWebView` subclass that augments the iOS 16+ text selection edit menu with
/// DeskFleet's session search and quote actions when enabled by the active pane.
public final class DeskFleetWebView: WKWebView {
    internal weak var selectionMenuController: WebViewSelectionMenuController?

    public override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context else { return }
        selectionMenuController?.populateMenu(with: builder, in: self)
    }
}

/// `CAPBridgeViewController` subclass hosting `DeskFleetWebView` for native selection menu hooks.
open class DeskFleetBridgeViewController: CAPBridgeViewController {
    open override func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        DeskFleetWebView(frame: frame, configuration: configuration)
    }
}

final class WebViewSelectionMenuController {
    private static let menuIdentifier = UIMenu.Identifier("ai.yetanother.deskfleet.selectionMenu")
    private static let readSelectionScript = "window.getSelection()?.toString() ?? ''"

    private weak var webView: DeskFleetWebView?
    private var config: SelectionMenuConfig = .disabled
    private var onAction: ((SelectionMenuActionKind, String?) -> Void)?

    func install(
        on webView: DeskFleetWebView,
        onAction: @escaping (SelectionMenuActionKind, String?) -> Void
    ) {
        if self.webView === webView {
            self.onAction = onAction
            webView.selectionMenuController = self
            return
        }
        remove()
        self.webView = webView
        self.onAction = onAction
        webView.selectionMenuController = self
    }

    func update(config: SelectionMenuConfig) {
        self.config = config
    }

    func remove() {
        if webView?.selectionMenuController === self {
            webView?.selectionMenuController = nil
        }
        webView = nil
        onAction = nil
        config = .disabled
    }

    func populateMenu(with builder: any UIMenuBuilder, in webView: WKWebView) {
        builder.remove(menu: Self.menuIdentifier)
        let editable = Self.isEditableResponder(in: webView)
        let items = config.resolvedItems(isEditable: editable)
        guard !items.isEmpty else { return }

        let actions = items.map { spec in
            UIAction(
                title: spec.title,
                image: UIImage(systemName: spec.systemImageName),
                identifier: UIAction.Identifier("ai.yetanother.deskfleet.selection.\(spec.action.rawValue)")
            ) { [weak self, weak webView] _ in
                guard let self, let webView else { return }
                self.dispatch(action: spec.action, in: webView)
            }
        }

        let menu = UIMenu(identifier: Self.menuIdentifier, options: .displayInline, children: actions)
        if builder.menu(for: .standardEdit) != nil {
            builder.insertSibling(menu, afterMenu: .standardEdit)
        } else {
            builder.insertChild(menu, atStartOfMenu: .root)
        }
    }

    private func dispatch(action: SelectionMenuActionKind, in webView: WKWebView) {
        webView.evaluateJavaScript(Self.readSelectionScript) { [weak self] result, _ in
            let text = result as? String
            DispatchQueue.main.async {
                self?.onAction?(action, text)
            }
        }
    }

    private static func isEditableResponder(in root: UIView) -> Bool {
        guard let responder = findFirstResponder(in: root) else { return false }
        return responder.canPerformAction(#selector(UIResponderStandardEditActions.cut(_:)), withSender: nil)
            || responder.canPerformAction(#selector(UIResponderStandardEditActions.paste(_:)), withSender: nil)
    }

    private static func findFirstResponder(in view: UIView) -> UIResponder? {
        if view.isFirstResponder { return view }
        for subview in view.subviews {
            if let found = findFirstResponder(in: subview) { return found }
        }
        return nil
    }
}
