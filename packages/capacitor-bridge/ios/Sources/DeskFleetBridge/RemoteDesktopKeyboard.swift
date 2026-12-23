import UIKit

@_silgen_name("deskfleet_ios_video_reset_keys")
func resetHardwareKeys(_ view: UnsafeMutableRawPointer)

@_silgen_name("deskfleet_ios_ime_presses")
private func routePresses(_ view: UnsafeMutableRawPointer, _ presses: UnsafeRawPointer,
                          _ pressed: Bool, _ composing: Bool) -> UnsafeRawPointer

/// UIKit owns marked text and candidate selection; only committed edits leave the device.
final class RemoteDesktopKeyboard: UITextView, UITextViewDelegate {
    private static let anchor = "\u{200B}"
    private static let maxPreviewChars = 200
    weak var video: UIView?
    var canForwardShortcut: (() -> Bool)?
    var isModifierShortcut: ((String) -> Bool)?
    var sendText: ((String) -> Void)?
    var sendKey: ((String) -> Void)?
    var visibilityChanged: ((Bool) -> Void)?
    var composingTextChanged: ((String) -> Void)?
    private var committedPreview = ""

    init() {
        super.init(frame: .zero, textContainer: nil)
        delegate = self
        autocorrectionType = .no
        autocapitalizationType = .none
        smartQuotesType = .no
        smartDashesType = .no
        smartInsertDeleteType = .no
        spellCheckingType = .no
        textContentType = .none
        keyboardDismissMode = .none
        accessibilityLabel = "Remote desktop keyboard"
        alpha = 0.01
        reset(clearPreview: true)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func configure(secure: Bool) {
        guard isSecureTextEntry != secure else { return }
        isSecureTextEntry = secure
        if isFirstResponder { reloadInputViews() }
    }

    override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
        super.setMarkedText(markedText, selectedRange: selectedRange)
        publishLiveText(fallbackMarked: markedText)
    }

    override func unmarkText() {
        super.unmarkText()
        publishLiveText()
    }

    private func currentUncommittedText(fallbackMarked: String? = nil) -> String {
        guard let markedRange = markedTextRange else { return "" }
        let raw = text ?? ""
        let stripped = raw.hasPrefix(Self.anchor) ? String(raw.dropFirst()) : raw
        if !stripped.isEmpty { return stripped }
        if let rangeText = text(in: markedRange), !rangeText.isEmpty { return rangeText }
        return fallbackMarked ?? ""
    }

    private func publishLiveText(fallbackMarked: String? = nil) {
        let uncommitted = currentUncommittedText(fallbackMarked: fallbackMarked)
        composingTextChanged?(committedPreview + uncommitted)
    }

    private func appendPreview(_ committed: String) {
        let sanitized = committed.replacingOccurrences(of: "\r", with: "")
        if let lastNewline = sanitized.lastIndex(of: "\n") {
            let tail = sanitized[sanitized.index(after: lastNewline)...]
            committedPreview = String(tail.suffix(Self.maxPreviewChars))
        } else {
            committedPreview += sanitized
            if committedPreview.count > Self.maxPreviewChars {
                committedPreview = String(committedPreview.suffix(Self.maxPreviewChars))
            }
        }
    }

    private func unhandled(_ presses: Set<UIPress>, pressed: Bool) -> Set<UIPress> {
        guard let video, canForwardShortcut?() == true else { return presses }
        let set = presses as NSSet
        let result = withExtendedLifetime(set) {
            routePresses(Unmanaged.passUnretained(video).toOpaque(),
                         Unmanaged.passUnretained(set).toOpaque(), pressed, markedTextRange != nil)
        }
        return Unmanaged<NSSet>.fromOpaque(result).takeRetainedValue() as! Set<UIPress>
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = unhandled(presses, pressed: true)
        if !rest.isEmpty { super.pressesBegan(rest, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = unhandled(presses, pressed: false)
        if !rest.isEmpty { super.pressesEnded(rest, with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = unhandled(presses, pressed: false)
        if !rest.isEmpty { super.pressesCancelled(rest, with: event) }
    }

    func reset(clearPreview: Bool = false) {
        if clearPreview { committedPreview = "" }
        text = Self.anchor
        selectedRange = NSRange(location: 1, length: 0)
        publishLiveText()
    }

    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText replacement: String) -> Bool {
        // Marked-text edits stay local, including deleting a candidate syllable.
        guard markedTextRange == nil else { return true }
        if replacement == "\n" {
            committedPreview = ""
            publishLiveText()
            sendKey?("Enter")
            return false
        }
        if replacement.isEmpty && (text == Self.anchor || text.isEmpty) {
            if !committedPreview.isEmpty {
                committedPreview.removeLast()
                publishLiveText()
            }
            sendKey?("Backspace")
            return false
        }
        return true
    }

    func textViewDidChange(_ textView: UITextView) {
        guard markedTextRange == nil else {
            publishLiveText()
            return
        }
        let committed = text.hasPrefix(Self.anchor) ? String(text.dropFirst()) : text ?? ""
        if !committed.isEmpty {
            if isModifierShortcut?(committed) != true { appendPreview(committed) }
            sendText?(committed)
        }
        reset()
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
        if markedTextRange != nil { publishLiveText() }
    }

    func textViewDidBeginEditing(_ textView: UITextView) { visibilityChanged?(true) }
    func textViewDidEndEditing(_ textView: UITextView) {
        if let video { resetHardwareKeys(Unmanaged.passUnretained(video).toOpaque()) }
        reset(clearPreview: true)
        visibilityChanged?(false)
    }
}
