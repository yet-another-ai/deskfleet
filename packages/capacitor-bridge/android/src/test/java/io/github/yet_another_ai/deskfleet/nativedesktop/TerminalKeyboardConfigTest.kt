package io.github.yet_another_ai.deskfleet.nativedesktop

import android.text.InputType
import android.view.inputmethod.EditorInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalKeyboardConfigTest {
    @Test
    fun leavesEditorInfoUnchangedWhenInactive() {
        val originalType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
        val originalIme = EditorInfo.IME_ACTION_SEND
        assertEquals(originalType, TerminalKeyboardEditorConfig.resolveInputType(originalType, terminalActive = false))
        assertEquals(originalIme, TerminalKeyboardEditorConfig.resolveImeOptions(originalIme, terminalActive = false))
    }

    @Test
    fun appliesVisiblePasswordNoSuggestionsAndAsciiFlagsWhenActive() {
        val originalType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
        val originalIme = EditorInfo.IME_ACTION_NONE

        val resolvedType = TerminalKeyboardEditorConfig.resolveInputType(originalType, terminalActive = true)
        val resolvedIme = TerminalKeyboardEditorConfig.resolveImeOptions(originalIme, terminalActive = true)

        assertEquals(TerminalKeyboardEditorConfig.TERMINAL_INPUT_TYPE, resolvedType)
        assertTrue((resolvedType and InputType.TYPE_CLASS_TEXT) != 0)
        assertTrue((resolvedType and InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD) != 0)
        assertTrue((resolvedType and InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS) != 0)
        assertTrue((resolvedIme and EditorInfo.IME_FLAG_FORCE_ASCII) != 0)
        assertTrue((resolvedIme and EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING) != 0)
        assertEquals("en-US", TerminalKeyboardEditorConfig.TERMINAL_LOCALE_TAGS)
    }
}
