import XCTest
@testable import DeskFleetLocalFiles

final class SelectionMenuStateTests: XCTestCase {
    func testResolvedItemsIncludeSearchAndQuoteWhenEnabledAndNotEditable() {
        let config = SelectionMenuConfig(
            canSearch: true,
            canQuote: true,
            searchLabel: "Find in session",
            quoteLabel: "Quote selection"
        )
        XCTAssertEqual(
            config.resolvedItems(isEditable: false),
            [
                SelectionMenuItemSpec(action: .search, title: "Find in session", systemImageName: "magnifyingglass"),
                SelectionMenuItemSpec(action: .quote, title: "Quote selection", systemImageName: "quote.bubble"),
            ]
        )
    }

    func testResolvedItemsHideEverythingInEditableFields() {
        let config = SelectionMenuConfig(
            canSearch: true,
            canQuote: true,
            searchLabel: "Find in session",
            quoteLabel: "Quote selection"
        )
        XCTAssertEqual(config.resolvedItems(isEditable: true), [])
    }

    func testResolvedItemsRespectCapabilitiesAndNonEmptyLabels() {
        let searchOnly = SelectionMenuConfig(
            canSearch: true,
            canQuote: false,
            searchLabel: "  在会话中查找  ",
            quoteLabel: "引用选中文本"
        )
        XCTAssertEqual(
            searchOnly.resolvedItems(isEditable: false),
            [SelectionMenuItemSpec(action: .search, title: "在会话中查找", systemImageName: "magnifyingglass")]
        )

        let blankLabels = SelectionMenuConfig(
            canSearch: true,
            canQuote: true,
            searchLabel: "   ",
            quoteLabel: ""
        )
        XCTAssertEqual(blankLabels.resolvedItems(isEditable: false), [])
        XCTAssertEqual(SelectionMenuConfig.disabled.resolvedItems(isEditable: false), [])
    }

    func testEventPayloadIncludesNonEmptySelectionAndOmitsBlank() {
        XCTAssertEqual(
            selectionMenuEventPayload(action: .search, selectedText: "needle"),
            ["action": "search", "selectedText": "needle"]
        )
        XCTAssertEqual(
            selectionMenuEventPayload(action: .quote, selectedText: "   \n "),
            ["action": "quote"]
        )
        XCTAssertEqual(
            selectionMenuEventPayload(action: .quote, selectedText: nil),
            ["action": "quote"]
        )
    }
}
