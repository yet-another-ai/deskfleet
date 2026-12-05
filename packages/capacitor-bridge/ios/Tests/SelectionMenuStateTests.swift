import XCTest
@testable import DeskFleetLocalFiles

final class SelectionMenuStateTests: XCTestCase {
    func testResolvedItemsRespectCapabilitiesEditableStateAndLabels() {
        let full = SelectionMenuConfig(canSearch: true, canQuote: true, searchLabel: "Find in session", quoteLabel: "Quote selection")
        XCTAssertEqual(full.resolvedItems(isEditable: false), [
            .init(action: .search, title: "Find in session", systemImageName: "magnifyingglass"),
            .init(action: .quote, title: "Quote selection", systemImageName: "quote.bubble"),
        ])
        XCTAssertEqual(full.resolvedItems(isEditable: true), [])

        let searchOnly = SelectionMenuConfig(canSearch: true, canQuote: false, searchLabel: "  在会话中查找  ", quoteLabel: "引用选中文本")
        XCTAssertEqual(searchOnly.resolvedItems(isEditable: false), [.init(action: .search, title: "在会话中查找", systemImageName: "magnifyingglass")])
        XCTAssertEqual(SelectionMenuConfig(canSearch: true, canQuote: true, searchLabel: " ", quoteLabel: "").resolvedItems(isEditable: false), [])
        XCTAssertEqual(SelectionMenuConfig.disabled.resolvedItems(isEditable: false), [])
    }

    func testEventPayloadIncludesNonEmptySelectionAndOmitsBlank() {
        XCTAssertEqual(selectionMenuEventPayload(action: .search, selectedText: "needle"), ["action": "search", "selectedText": "needle"])
        XCTAssertEqual(selectionMenuEventPayload(action: .quote, selectedText: "  \n "), ["action": "quote"])
        XCTAssertEqual(selectionMenuEventPayload(action: .quote, selectedText: nil), ["action": "quote"])
    }
}
