import Foundation

internal let terminalKeyboardAnchor = "\u{200B}"
internal let terminalKeyboardContextIdentifier = "ai.yetanother.deskfleet.terminal"

internal struct TerminalHardwareKeyModifiers: Equatable {
    let ctrl: Bool
    let alt: Bool
    let shift: Bool
    let meta: Bool

    init(ctrl: Bool = false, alt: Bool = false, shift: Bool = false, meta: Bool = false) {
        self.ctrl = ctrl
        self.alt = alt
        self.shift = shift
        self.meta = meta
    }

    var hasCommandModifier: Bool { ctrl || alt || meta }
}

internal struct TerminalKeyResolution: Equatable {
    let key: String
    let modifiers: TerminalHardwareKeyModifiers
}

internal func extractCommittedTerminalText(raw: String, anchor: String = terminalKeyboardAnchor) -> String {
    raw.hasPrefix(anchor) ? String(raw.dropFirst(anchor.count)) : raw
}

/// Maps USB HID usage codes (`UIKeyboardHIDUsage.rawValue`) and command-modified keys
/// from hardware keyboards into logical terminal key identifiers.
internal func resolveTerminalHardwareKey(
    hidUsage: Int,
    charactersIgnoringModifiers: String,
    modifiers: TerminalHardwareKeyModifiers,
    composing: Bool
) -> TerminalKeyResolution? {
    guard !composing else { return nil }
    // Modifier-only keys and Caps Lock must remain with UIKit so modifier tracking stays intact.
    if (0xE0...0xE7).contains(hidUsage) || hidUsage == 0x39 { return nil }

    let specialKey: String? = switch hidUsage {
    case 0x28, 0x58: "Enter"
    case 0x29: "Escape"
    case 0x2A: "Backspace"
    case 0x2B: "Tab"
    case 0x4A: "Home"
    case 0x4B: "PageUp"
    case 0x4C: "Delete"
    case 0x4D: "End"
    case 0x4E: "PageDown"
    case 0x4F: "ArrowRight"
    case 0x50: "ArrowLeft"
    case 0x51: "ArrowDown"
    case 0x52: "ArrowUp"
    case 0x3A...0x45: "F\(hidUsage - 0x3A + 1)"
    default: nil
    }
    if let specialKey {
        return TerminalKeyResolution(key: specialKey, modifiers: modifiers)
    }

    guard modifiers.hasCommandModifier, charactersIgnoringModifiers.count == 1 else { return nil }
    guard let scalar = charactersIgnoringModifiers.unicodeScalars.first, scalar.value >= 0x20 else { return nil }
    return TerminalKeyResolution(key: charactersIgnoringModifiers, modifiers: modifiers)
}

internal func terminalKeyboardTextPayload(_ text: String) -> [String: Any] {
    ["kind": "text", "text": text]
}

internal func terminalKeyboardPastePayload(_ text: String) -> [String: Any] {
    ["kind": "paste", "text": text]
}

internal func terminalKeyboardKeyPayload(_ resolution: TerminalKeyResolution) -> [String: Any] {
    var payload: [String: Any] = ["kind": "key", "key": resolution.key]
    if resolution.modifiers.ctrl { payload["ctrl"] = true }
    if resolution.modifiers.alt { payload["alt"] = true }
    if resolution.modifiers.shift { payload["shift"] = true }
    if resolution.modifiers.meta { payload["meta"] = true }
    return payload
}

internal func terminalKeyboardBlurPayload() -> [String: Any] {
    ["kind": "blur"]
}
