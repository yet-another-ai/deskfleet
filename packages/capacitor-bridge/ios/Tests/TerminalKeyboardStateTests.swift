import XCTest
@testable import DeskFleetLocalFiles

final class TerminalKeyboardStateTests: XCTestCase {
    func testExtractsCommittedTextWithoutLeadingAnchor() {
        XCTAssertEqual(extractCommittedTerminalText(raw: "\(terminalKeyboardAnchor)ls -la"), "ls -la")
        XCTAssertEqual(extractCommittedTerminalText(raw: terminalKeyboardAnchor), "")
        XCTAssertEqual(extractCommittedTerminalText(raw: "pwd"), "pwd")
        XCTAssertEqual(extractCommittedTerminalText(raw: "\(terminalKeyboardAnchor)你好"), "你好")
    }

    func testResolvesSpecialAndCommandModifiedHardwareKeys() {
        XCTAssertEqual(
            resolveTerminalHardwareKey(hidUsage: 0x52, charactersIgnoringModifiers: "", modifiers: .init(), composing: false),
            TerminalKeyResolution(key: "ArrowUp", modifiers: .init())
        )
        XCTAssertEqual(
            resolveTerminalHardwareKey(hidUsage: 0x29, charactersIgnoringModifiers: "", modifiers: .init(), composing: false),
            TerminalKeyResolution(key: "Escape", modifiers: .init())
        )
        XCTAssertEqual(
            resolveTerminalHardwareKey(hidUsage: 0x3A, charactersIgnoringModifiers: "", modifiers: .init(), composing: false),
            TerminalKeyResolution(key: "F1", modifiers: .init())
        )
        XCTAssertEqual(
            resolveTerminalHardwareKey(hidUsage: 0x45, charactersIgnoringModifiers: "", modifiers: .init(), composing: false),
            TerminalKeyResolution(key: "F12", modifiers: .init())
        )
        XCTAssertEqual(
            resolveTerminalHardwareKey(hidUsage: 0x06, charactersIgnoringModifiers: "c", modifiers: .init(ctrl: true), composing: false),
            TerminalKeyResolution(key: "c", modifiers: .init(ctrl: true))
        )
        XCTAssertEqual(
            resolveTerminalHardwareKey(hidUsage: 0x09, charactersIgnoringModifiers: "f", modifiers: .init(meta: true), composing: false),
            TerminalKeyResolution(key: "f", modifiers: .init(meta: true))
        )
    }

    func testLeavesPlainTypingModifiersAndCompositionToUIKit() {
        XCTAssertNil(
            resolveTerminalHardwareKey(hidUsage: 0x04, charactersIgnoringModifiers: "a", modifiers: .init(), composing: false)
        )
        XCTAssertNil(
            resolveTerminalHardwareKey(hidUsage: 0x04, charactersIgnoringModifiers: "A", modifiers: .init(shift: true), composing: false)
        )
        XCTAssertNil(
            resolveTerminalHardwareKey(hidUsage: 0xE0, charactersIgnoringModifiers: "", modifiers: .init(ctrl: true), composing: false)
        )
        XCTAssertNil(
            resolveTerminalHardwareKey(hidUsage: 0x28, charactersIgnoringModifiers: "\r", modifiers: .init(), composing: true)
        )
    }

    func testBuildsExpectedPayloads() {
        let keyPayload = terminalKeyboardKeyPayload(TerminalKeyResolution(key: "c", modifiers: .init(ctrl: true)))
        XCTAssertEqual(keyPayload["kind"] as? String, "key")
        XCTAssertEqual(keyPayload["key"] as? String, "c")
        XCTAssertEqual(keyPayload["ctrl"] as? Bool, true)
        XCTAssertNil(keyPayload["alt"])

        let textPayload = terminalKeyboardTextPayload("echo")
        XCTAssertEqual(textPayload["kind"] as? String, "text")
        XCTAssertEqual(textPayload["text"] as? String, "echo")

        let pastePayload = terminalKeyboardPastePayload("line1\nline2")
        XCTAssertEqual(pastePayload["kind"] as? String, "paste")
        XCTAssertEqual(pastePayload["text"] as? String, "line1\nline2")

        XCTAssertEqual(terminalKeyboardBlurPayload()["kind"] as? String, "blur")
    }
}
