package io.github.yet_another_ai.deskfleet.nativedesktop

import org.json.JSONArray

internal enum class SelectionMenuAction(val wireName: String) {
    SEARCH("search"),
    QUOTE("quote"),
}

internal data class SelectionMenuItemSpec(
    val action: SelectionMenuAction,
    val itemId: Int,
    val order: Int,
    val title: String,
)

internal data class SelectionMenuConfig(
    val canSearch: Boolean,
    val canQuote: Boolean,
    val searchLabel: String,
    val quoteLabel: String,
) {
    fun resolvedItems(isEditable: Boolean): List<SelectionMenuItemSpec> {
        if (isEditable) return emptyList()
        val items = ArrayList<SelectionMenuItemSpec>(2)
        val trimmedSearch = searchLabel.trim()
        if (canSearch && trimmedSearch.isNotEmpty()) {
            items.add(
                SelectionMenuItemSpec(
                    action = SelectionMenuAction.SEARCH,
                    itemId = SEARCH_ITEM_ID,
                    order = SEARCH_ITEM_ORDER,
                    title = trimmedSearch,
                ),
            )
        }
        val trimmedQuote = quoteLabel.trim()
        if (canQuote && trimmedQuote.isNotEmpty()) {
            items.add(
                SelectionMenuItemSpec(
                    action = SelectionMenuAction.QUOTE,
                    itemId = QUOTE_ITEM_ID,
                    order = QUOTE_ITEM_ORDER,
                    title = trimmedQuote,
                ),
            )
        }
        return items
    }

    companion object {
        val DISABLED = SelectionMenuConfig(
            canSearch = false,
            canQuote = false,
            searchLabel = "",
            quoteLabel = "",
        )

        const val SEARCH_ITEM_ID = 0x4446_5301
        const val QUOTE_ITEM_ID = 0x4446_5302
        // Match WebView's Copy order (3) so insertion order places Search and Quote immediately
        // after Copy and ahead of Share (4) directly on the primary floating toolbar.
        const val SEARCH_ITEM_ORDER = 3
        const val QUOTE_ITEM_ORDER = 3

        fun actionForItemId(itemId: Int): SelectionMenuAction? = when (itemId) {
            SEARCH_ITEM_ID -> SelectionMenuAction.SEARCH
            QUOTE_ITEM_ID -> SelectionMenuAction.QUOTE
            else -> null
        }
    }
}

/** Decodes the JSON-encoded string value returned by Android WebView.evaluateJavascript. */
internal fun decodeJsSelectionString(raw: String?): String? {
    if (raw == null || raw.length < 2 || raw.first() != '"' || raw.last() != '"') return null
    return runCatching {
        val array = JSONArray("[$raw]")
        if (array.length() != 1 || array.isNull(0)) null else array.optString(0).takeIf { it.isNotBlank() }
    }.getOrNull()
}
