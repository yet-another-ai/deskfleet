import Foundation

public enum SelectionMenuActionKind: String, Equatable, Sendable { case search, quote }

public struct SelectionMenuItemSpec: Equatable, Sendable {
    public let action: SelectionMenuActionKind
    public let title: String
    public let systemImageName: String
    public init(action: SelectionMenuActionKind, title: String, systemImageName: String) {
        self.action = action; self.title = title; self.systemImageName = systemImageName
    }
}

public struct SelectionMenuConfig: Equatable, Sendable {
    public var canSearch, canQuote: Bool
    public var searchLabel, quoteLabel: String
    public static let disabled = Self(canSearch: false, canQuote: false, searchLabel: "", quoteLabel: "")

    public init(canSearch: Bool, canQuote: Bool, searchLabel: String, quoteLabel: String) {
        self.canSearch = canSearch; self.canQuote = canQuote
        self.searchLabel = searchLabel; self.quoteLabel = quoteLabel
    }

    public func resolvedItems(isEditable: Bool) -> [SelectionMenuItemSpec] {
        guard !isEditable else { return [] }
        let search = searchLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let quote = quoteLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        var items: [SelectionMenuItemSpec] = []
        if canSearch, !search.isEmpty { items.append(.init(action: .search, title: search, systemImageName: "magnifyingglass")) }
        if canQuote, !quote.isEmpty { items.append(.init(action: .quote, title: quote, systemImageName: "quote.bubble")) }
        return items
    }
}

public func selectionMenuEventPayload(action: SelectionMenuActionKind, selectedText: String?) -> [String: String] {
    var payload = ["action": action.rawValue]
    if let selectedText, !selectedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { payload["selectedText"] = selectedText }
    return payload
}
