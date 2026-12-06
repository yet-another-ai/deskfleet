package io.github.yet_another_ai.deskfleet.nativedesktop

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SelectionMenuStateTest {
    @Test
    fun resolvesItemsRespectingCapabilitiesEditableStateAndLabels() {
        val full = SelectionMenuConfig(canSearch = true, canQuote = true, searchLabel = "Find in session", quoteLabel = "Quote selection")
        assertEquals(
            listOf(
                Triple("search", SelectionMenuConfig.SEARCH_ITEM_ID, "Find in session"),
                Triple("quote", SelectionMenuConfig.QUOTE_ITEM_ID, "Quote selection"),
            ),
            full.resolvedItems(isEditable = false),
        )
        assertEquals(emptyList<Triple<String, Int, String>>(), full.resolvedItems(isEditable = true))

        val searchOnly = SelectionMenuConfig(canSearch = true, canQuote = false, searchLabel = "  在会话中查找  ", quoteLabel = "引用选中文本")
        assertEquals(listOf(Triple("search", SelectionMenuConfig.SEARCH_ITEM_ID, "在会话中查找")), searchOnly.resolvedItems(isEditable = false))
        assertEquals(emptyList<Triple<String, Int, String>>(), SelectionMenuConfig(true, true, "  ", "").resolvedItems(isEditable = false))
        assertEquals(emptyList<Triple<String, Int, String>>(), SelectionMenuConfig.DISABLED.resolvedItems(isEditable = false))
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
