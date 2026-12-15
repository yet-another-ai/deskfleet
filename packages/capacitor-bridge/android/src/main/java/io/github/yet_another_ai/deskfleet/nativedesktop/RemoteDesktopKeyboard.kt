package io.github.yet_another_ai.deskfleet.nativedesktop

import android.content.Context
import android.text.InputType
import android.text.SpannableStringBuilder
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager

/** A real Android text editor lets every installed IME compose locally before committing remotely. */
internal class RemoteDesktopKeyboard(context: Context, private val input: RemoteDesktopInput) : View(context) {
    private var clearComposition: () -> Unit = {}
    var onInput: () -> Unit = {}
    var onComposingTextChanged: (String) -> Unit = {}
    var preIme: (KeyEvent) -> Boolean = { false }
    private var composing: () -> Boolean = { false }
    var secure: Boolean = false
        set(value) {
            if (field == value) return
            field = value
            if (hasFocus()) context.getSystemService(InputMethodManager::class.java)?.restartInput(this)
        }

    init {
        isFocusable = true
        isFocusableInTouchMode = true
        contentDescription = "Remote desktop keyboard"
    }

    override fun onCheckIsTextEditor() = true

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS or
            if (secure) InputType.TYPE_TEXT_VARIATION_PASSWORD else 0
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN or
            EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_ACTION_NONE
        outAttrs.initialSelStart = 0
        outAttrs.initialSelEnd = 0
        return object : BaseInputConnection(this, true) {
            private val buffer = SpannableStringBuilder()
            private val committedPreview = StringBuilder()

            private fun publishPreview() {
                onComposingTextChanged(committedPreview.toString() + buffer.toString())
            }

            private fun appendPreview(committed: String) {
                val sanitized = committed.replace("\r", "")
                val lastNewline = sanitized.lastIndexOf('\n')
                if (lastNewline >= 0) {
                    committedPreview.clear()
                    committedPreview.append(sanitized.substring(lastNewline + 1))
                } else {
                    committedPreview.append(sanitized)
                }
                if (committedPreview.length > MAX_PREVIEW_CHARS) {
                    committedPreview.delete(0, committedPreview.length - MAX_PREVIEW_CHARS)
                }
            }

            init {
                clearComposition = {
                    buffer.clear()
                    committedPreview.clear()
                    removeComposingSpans(buffer)
                    onComposingTextChanged("")
                }
                composing = { getComposingSpanStart(buffer) >= 0 }
            }
            override fun getEditable() = buffer

            override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean {
                val handled = super.setComposingText(text, newCursorPosition)
                publishPreview()
                return handled
            }

            override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
                val value = text?.toString()
                if (!value.isNullOrEmpty()) {
                    appendPreview(value)
                    input.text(value)
                }
                buffer.clear()
                removeComposingSpans(buffer)
                publishPreview()
                onInput()
                return true
            }

            override fun finishComposingText(): Boolean {
                if (buffer.isNotEmpty()) {
                    val value = buffer.toString()
                    appendPreview(value)
                    input.text(value)
                }
                buffer.clear()
                removeComposingSpans(buffer)
                publishPreview()
                onInput()
                return true
            }

            override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
                if (buffer.isNotEmpty()) {
                    val handled = super.deleteSurroundingText(beforeLength, afterLength)
                    publishPreview()
                    return handled
                }
                val count = beforeLength.coerceIn(0, 128)
                repeat(count) { input.stroke("Backspace") }
                if (count > 0 && committedPreview.isNotEmpty()) {
                    val drop = count.coerceAtMost(committedPreview.length)
                    committedPreview.delete(committedPreview.length - drop, committedPreview.length)
                    publishPreview()
                }
                repeat(afterLength.coerceIn(0, 128)) { input.stroke("Delete") }
                onInput()
                return true
            }

            override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
                if (buffer.isNotEmpty()) return super.deleteSurroundingTextInCodePoints(beforeLength, afterLength)
                return deleteSurroundingText(beforeLength, afterLength)
            }

            override fun sendKeyEvent(event: KeyEvent): Boolean {
                val code = fallbackCode(event.keyCode)
                if (code == null || event.action !in KEY_ACTIONS) return super.sendKeyEvent(event)
                if (event.action == KeyEvent.ACTION_DOWN) {
                    if (code == "Enter" || code == "NumpadEnter") {
                        committedPreview.clear()
                        publishPreview()
                    } else if (code == "Backspace" && committedPreview.isNotEmpty()) {
                        committedPreview.deleteCharAt(committedPreview.length - 1)
                        publishPreview()
                    }
                }
                input.key(code, event.action == KeyEvent.ACTION_DOWN, event.repeatCount > 0)
                onInput()
                return true
            }

            override fun performEditorAction(actionCode: Int): Boolean {
                committedPreview.clear()
                publishPreview()
                input.stroke("Enter")
                onInput()
                return true
            }

            override fun closeConnection() {
                // Closing or hiding an IME cancels an uncommitted composition.
                buffer.clear()
                committedPreview.clear()
                onComposingTextChanged("")
                super.closeConnection()
            }
        }
    }

    fun cancelComposition() {
        clearComposition()
        if (hasFocus()) context.getSystemService(InputMethodManager::class.java)?.restartInput(this)
    }

    override fun onKeyPreIme(keyCode: Int, event: KeyEvent): Boolean =
        preIme(event) || super.onKeyPreIme(keyCode, event)

    fun handleHardware(event: KeyEvent, beforeIme: Boolean): Boolean {
        if (!event.isFromSource(android.view.InputDevice.SOURCE_KEYBOARD) || event.isSystem ||
            event.flags and KeyEvent.FLAG_SOFT_KEYBOARD != 0 || event.action !in KEY_ACTIONS) return false
        val code = (if (event.scanCode > 0) DeskFleetBridge.nativePhysicalKeyCode(event.scanCode) else null)
            ?: fallbackCode(event.keyCode) ?: return false
        val owned = input.ownsHardwareKey(code)
        if (beforeIme && !owned && !event.isCtrlPressed && !event.isMetaPressed && !event.isAltPressed) return false
        if (hasFocus() && composing() && !owned) return false
        if (event.isCanceled) input.release()
        else input.hardwareKey(code, event.action == KeyEvent.ACTION_DOWN, event.repeatCount > 0, event.metaState)
        onInput()
        return true
    }

    companion object {
        private const val MAX_PREVIEW_CHARS = 200
        private val KEY_ACTIONS = setOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)

        // Virtual devices and some IMEs have no evdev scan position.
        private fun fallbackCode(keyCode: Int): String? = when (keyCode) {
            in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z -> "Key${('A'.code + keyCode - KeyEvent.KEYCODE_A).toChar()}"
            in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> "Digit${keyCode - KeyEvent.KEYCODE_0}"
            in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12 -> "F${keyCode - KeyEvent.KEYCODE_F1 + 1}"
            KeyEvent.KEYCODE_ENTER -> "Enter"
            KeyEvent.KEYCODE_NUMPAD_ENTER -> "NumpadEnter"
            in KeyEvent.KEYCODE_NUMPAD_0..KeyEvent.KEYCODE_NUMPAD_9 -> "Numpad${keyCode - KeyEvent.KEYCODE_NUMPAD_0}"
            KeyEvent.KEYCODE_NUMPAD_ADD -> "NumpadAdd"
            KeyEvent.KEYCODE_NUMPAD_SUBTRACT -> "NumpadSubtract"
            KeyEvent.KEYCODE_NUMPAD_MULTIPLY -> "NumpadMultiply"
            KeyEvent.KEYCODE_NUMPAD_DIVIDE -> "NumpadDivide"
            KeyEvent.KEYCODE_NUMPAD_DOT -> "NumpadDecimal"
            KeyEvent.KEYCODE_NUMPAD_EQUALS -> "NumpadEqual"
            KeyEvent.KEYCODE_CAPS_LOCK -> "CapsLock"
            KeyEvent.KEYCODE_SCROLL_LOCK -> "ScrollLock"
            KeyEvent.KEYCODE_NUM_LOCK -> "NumLock"
            KeyEvent.KEYCODE_INSERT -> "Insert"
            KeyEvent.KEYCODE_BREAK -> "Pause"
            KeyEvent.KEYCODE_SYSRQ -> "PrintScreen"
            KeyEvent.KEYCODE_DEL -> "Backspace"
            KeyEvent.KEYCODE_FORWARD_DEL -> "Delete"
            KeyEvent.KEYCODE_TAB -> "Tab"
            KeyEvent.KEYCODE_ESCAPE -> "Escape"
            KeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
            KeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
            KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
            KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
            KeyEvent.KEYCODE_MOVE_HOME -> "Home"
            KeyEvent.KEYCODE_MOVE_END -> "End"
            KeyEvent.KEYCODE_PAGE_UP -> "PageUp"
            KeyEvent.KEYCODE_PAGE_DOWN -> "PageDown"
            KeyEvent.KEYCODE_CTRL_LEFT -> "ControlLeft"
            KeyEvent.KEYCODE_CTRL_RIGHT -> "ControlRight"
            KeyEvent.KEYCODE_ALT_LEFT -> "AltLeft"
            KeyEvent.KEYCODE_ALT_RIGHT -> "AltRight"
            KeyEvent.KEYCODE_SHIFT_LEFT -> "ShiftLeft"
            KeyEvent.KEYCODE_SHIFT_RIGHT -> "ShiftRight"
            KeyEvent.KEYCODE_META_LEFT -> "MetaLeft"
            KeyEvent.KEYCODE_META_RIGHT -> "MetaRight"
            KeyEvent.KEYCODE_SPACE -> "Space"
            KeyEvent.KEYCODE_MINUS -> "Minus"
            KeyEvent.KEYCODE_EQUALS -> "Equal"
            KeyEvent.KEYCODE_LEFT_BRACKET -> "BracketLeft"
            KeyEvent.KEYCODE_RIGHT_BRACKET -> "BracketRight"
            KeyEvent.KEYCODE_BACKSLASH -> "Backslash"
            KeyEvent.KEYCODE_SEMICOLON -> "Semicolon"
            KeyEvent.KEYCODE_APOSTROPHE -> "Quote"
            KeyEvent.KEYCODE_COMMA -> "Comma"
            KeyEvent.KEYCODE_PERIOD -> "Period"
            KeyEvent.KEYCODE_SLASH -> "Slash"
            KeyEvent.KEYCODE_GRAVE -> "Backquote"
            else -> null
        }
    }
}
