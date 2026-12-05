import Foundation

public enum SelectionMenuActionKind: String, Equatable, Sendable {
    case search
    case quote
}

public struct SelectionMenuItemSpec: Equatable, Sendable {
    public let action: SelectionMenuActionKind
    public let title: String
    public let systemImageName: String

    public init(action: SelectionMenuActionKind, title: String, systemImageName: String) {
        self.action = action
        self.title = title
        self.systemImageName = systemImageName
    }
}

public struct SelectionMenuConfig: Equatable, Sendable {
    public var canSearch: Bool
    public var canQuote: Bool
    public var searchLabel: String
    public var quoteLabel: String

    public static let disabled = SelectionMenuConfig(
        canSearch: false,
        canQuote: false,
        searchLabel: "",
        quoteLabel: ""
    )

    public init(canSearch: Bool, canQuote: Bool, searchLabel: String, quoteLabel: String) {
        self.canSearch = canSearch
        self.canQuote = canQuote
        self.searchLabel = searchLabel
        self.quoteLabel = quoteLabel
    }

    public func resolvedItems(isEditable: Bool) -> [SelectionMenuItemSpec] {
        guard !isEditable else { return [] }
        var items: [SelectionMenuItemSpec] = []
        let trimmedSearch = searchLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if canSearch, !trimmedSearch.isEmpty {
            items.append(SelectionMenuItemSpec(
                action: .search,
                title: trimmedSearch,
                systemImageName: "magnifyingglass"
            ))
        }
        let trimmedQuote = quoteLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if canQuote, !trimmedQuote.isEmpty {
            items.append(SelectionMenuItemSpec(
                action: .quote,
                title: trimmedQuote,
                systemImageName: "quote.bubble"
            ))
        }
        return items
    }
}

public func selectionMenuEventPayload(
    action: SelectionMenuActionKind,
    selectedText: String?
) -> [String: String] {
    var payload: [String: String] = ["action": action.rawValue]
    if let selectedText, !selectedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        payload["selectedText"] = selectedText
    }
    return payload
}
