import UIKit

/// Native hidden `UITextView` backing mobile terminal input on iOS so UIKit receives
/// `.asciiCapable` and an isolated `textInputContextIdentifier` independently of `WKWebView`.
final class TerminalKeyboard: UITextView, UITextViewDelegate {
    var onEvent: (([String: Any]) -> Void)?
    private var suppressBlurEvent = false

    override var textInputContextIdentifier: String? {
        terminalKeyboardContextIdentifier
    }

    init() {
        super.init(frame: .zero, textContainer: nil)
        delegate = self
        keyboardType = .asciiCapable
        autocorrectionType = .no
        autocapitalizationType = .none
        smartQuotesType = .no
        smartDashesType = .no
        smartInsertDeleteType = .no
        spellCheckingType = .no
        if #available(iOS 17.0, *) {
            inlinePredictionType = .no
        }
        textContentType = .none
        keyboardDismissMode = .none
        inputAssistantItem.leadingBarButtonGroups = []
        inputAssistantItem.trailingBarButtonGroups = []
        accessibilityLabel = "Remote terminal keyboard"
        alpha = 0.01
        reset()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func activate(in hostView: UIView) {
        if superview !== hostView {
            removeFromSuperview()
            frame = .zero
            hostView.addSubview(self)
        }
        reset()
        suppressBlurEvent = false
        if !isFirstResponder {
            becomeFirstResponder()
        }
    }

    func deactivate() {
        suppressBlurEvent = true
        if isFirstResponder {
            resignFirstResponder()
        }
        reset()
        suppressBlurEvent = false
    }

    func reset() {
        text = terminalKeyboardAnchor
        selectedRange = NSRange(location: 1, length: 0)
    }

    override func paste(_ sender: Any?) {
        if let pasted = UIPasteboard.general.string, !pasted.isEmpty {
            onEvent?(terminalKeyboardPastePayload(pasted))
        }
        reset()
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var unhandled = Set<UIPress>()
        let composing = markedTextRange != nil
        for press in presses {
            guard let uiKey = press.key else {
                unhandled.insert(press)
                continue
            }
            let flags = uiKey.modifierFlags
            let modifiers = TerminalHardwareKeyModifiers(
                ctrl: flags.contains(.control),
                alt: flags.contains(.alternate),
                shift: flags.contains(.shift),
                meta: flags.contains(.command)
            )
            if !composing, modifiers.meta, !modifiers.ctrl, !modifiers.alt,
               uiKey.charactersIgnoringModifiers.lowercased() == "v" {
                paste(nil)
                continue
            }
            if let resolved = resolveTerminalHardwareKey(
                hidUsage: uiKey.keyCode.rawValue,
                charactersIgnoringModifiers: uiKey.charactersIgnoringModifiers,
                modifiers: modifiers,
                composing: composing
            ) {
                onEvent?(terminalKeyboardKeyPayload(resolved))
                continue
            }
            unhandled.insert(press)
        }
        if !unhandled.isEmpty {
            super.pressesBegan(unhandled, with: event)
        }
    }

    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText replacement: String) -> Bool {
        // Marked-text edits stay local when the user manually switches to an IME via the Globe key.
        guard markedTextRange == nil else { return true }
        if replacement == "\n" {
            onEvent?(terminalKeyboardKeyPayload(TerminalKeyResolution(key: "Enter", modifiers: .init())))
            return false
        }
        if replacement.isEmpty && (text == terminalKeyboardAnchor || text.isEmpty) {
            onEvent?(terminalKeyboardKeyPayload(TerminalKeyResolution(key: "Backspace", modifiers: .init())))
            return false
        }
        return true
    }

    func textViewDidChange(_ textView: UITextView) {
        guard markedTextRange == nil else { return }
        let committed = extractCommittedTerminalText(raw: text ?? "")
        if !committed.isEmpty {
            onEvent?(terminalKeyboardTextPayload(committed))
        }
        reset()
    }

    func textViewDidEndEditing(_ textView: UITextView) {
        reset()
        if !suppressBlurEvent {
            onEvent?(terminalKeyboardBlurPayload())
        }
    }
}
