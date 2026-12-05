package io.github.yet_another_ai.deskfleet.nativedesktop

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SelectionMenuStateTest {
    @Test
    fun resolvesSearchAndQuoteWhenEnabledAndNotEditable() {
        val config = SelectionMenuConfig(
            canSearch = true,
            canQuote = true,
            searchLabel = "Find in session",
            quoteLabel = "Quote selection",
        )
        assertEquals(
            listOf(
                SelectionMenuItemSpec(
                    action = SelectionMenuAction.SEARCH,
                    itemId = SelectionMenuConfig.SEARCH_ITEM_ID,
                    order = SelectionMenuConfig.SEARCH_ITEM_ORDER,
                    title = "Find in session",
                ),
                SelectionMenuItemSpec(
                    action = SelectionMenuAction.QUOTE,
                    itemId = SelectionMenuConfig.QUOTE_ITEM_ID,
                    order = SelectionMenuConfig.QUOTE_ITEM_ORDER,
                    title = "Quote selection",
                ),
            ),
            config.resolvedItems(isEditable = false),
        )
    }

    @Test
    fun hidesItemsInsideEditableMenus() {
        val config = SelectionMenuConfig(
            canSearch = true,
            canQuote = true,
            searchLabel = "Find in session",
            quoteLabel = "Quote selection",
        )
        assertEquals(emptyList<SelectionMenuItemSpec>(), config.resolvedItems(isEditable = true))
    }

    @Test
    fun respectsCapabilitiesAndBlankLabels() {
        val searchOnly = SelectionMenuConfig(
            canSearch = true,
            canQuote = false,
            searchLabel = "  在会话中查找  ",
            quoteLabel = "引用选中文本",
        )
        assertEquals(
            listOf(
                SelectionMenuItemSpec(
                    action = SelectionMenuAction.SEARCH,
                    itemId = SelectionMenuConfig.SEARCH_ITEM_ID,
                    order = SelectionMenuConfig.SEARCH_ITEM_ORDER,
                    title = "在会话中查找",
                ),
            ),
            searchOnly.resolvedItems(isEditable = false),
        )

        val blankLabels = SelectionMenuConfig(
            canSearch = true,
            canQuote = true,
            searchLabel = "  ",
            quoteLabel = "",
        )
        assertEquals(emptyList<SelectionMenuItemSpec>(), blankLabels.resolvedItems(isEditable = false))
        assertEquals(emptyList<SelectionMenuItemSpec>(), SelectionMenuConfig.DISABLED.resolvedItems(isEditable = false))
    }

    @Test
    fun mapsItemIdsToActions() {
        assertEquals(SelectionMenuAction.SEARCH, SelectionMenuConfig.actionForItemId(SelectionMenuConfig.SEARCH_ITEM_ID))
        assertEquals(SelectionMenuAction.QUOTE, SelectionMenuConfig.actionForItemId(SelectionMenuConfig.QUOTE_ITEM_ID))
        assertNull(SelectionMenuConfig.actionForItemId(android.R.id.copy))
    }

    @Test
    fun decodesJsSelectionStrings() {
        assertEquals("hello", decodeJsSelectionString("\"hello\""))
        assertEquals("line 1\n\"line 2\"", decodeJsSelectionString("\"line 1\\n\\\"line 2\\\"\""))
        assertEquals("中文引用", decodeJsSelectionString("\"中文引用\""))
        assertNull(decodeJsSelectionString("\"\""))
        assertNull(decodeJsSelectionString("\"   \\n \""))
        assertNull(decodeJsSelectionString("null"))
        assertNull(decodeJsSelectionString(null))
        assertNull(decodeJsSelectionString("not-json"))
    }
}
