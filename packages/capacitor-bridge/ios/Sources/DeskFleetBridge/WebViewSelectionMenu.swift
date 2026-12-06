import Capacitor
import UIKit
import WebKit

/// `WKWebView` subclass that injects DeskFleet's search and quote actions into the iOS 16+ text selection menu.
public final class DeskFleetWebView: WKWebView {
    private static let menuIdentifier = UIMenu.Identifier("ai.yetanother.deskfleet.selectionMenu")
    private static let readSelectionScript = "window.getSelection()?.toString() ?? ''"

    internal var selectionMenuConfig: SelectionMenuConfig = .disabled
    internal var onSelectionMenuAction: ((SelectionMenuActionKind, String?) -> Void)?

    public override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context else { return }
        builder.remove(menu: Self.menuIdentifier)

        let items = selectionMenuConfig.resolvedItems(isEditable: isEditableResponder(in: self))
        guard !items.isEmpty else { return }

        let actions = items.map { spec in
            UIAction(
                title: spec.title,
                image: UIImage(systemName: spec.systemImageName),
                identifier: UIAction.Identifier("ai.yetanother.deskfleet.selection.\(spec.action.rawValue)")
            ) { [weak self] _ in
                self?.evaluateJavaScript(Self.readSelectionScript) { [weak self] result, _ in
                    DispatchQueue.main.async { self?.onSelectionMenuAction?(spec.action, result as? String) }
                }
            }
        }
        let menu = UIMenu(identifier: Self.menuIdentifier, options: .displayInline, children: actions)
        if builder.menu(for: .standardEdit) != nil {
            builder.insertSibling(menu, afterMenu: .standardEdit)
        } else {
            builder.insertChild(menu, atStartOfMenu: .root)
        }
    }

    private func isEditableResponder(in view: UIView) -> Bool {
        if view.isFirstResponder {
            return view.canPerformAction(#selector(UIResponderStandardEditActions.cut(_:)), withSender: nil)
                || view.canPerformAction(#selector(UIResponderStandardEditActions.paste(_:)), withSender: nil)
        }
        return view.subviews.contains(where: isEditableResponder)
    }
}

/// `CAPBridgeViewController` subclass hosting `DeskFleetWebView` for native selection menu hooks.
open class DeskFleetBridgeViewController: CAPBridgeViewController {
    open override func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        DeskFleetWebView(frame: frame, configuration: configuration)
    }
}
